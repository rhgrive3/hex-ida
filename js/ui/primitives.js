/* Shared DOM primitives for canonical screens. No domain logic belongs here. */

import { uiRoot } from '../ui-root.js';
import { isJa as i18nIsJa } from '../i18n.js';
import { icon as lineIcon } from './icons.js';

/**
 * Identifier / address / search fields: iOS must not capitalize the first
 * letter ("Idx", "0X1F"), autocorrect names or underline them as typos, and
 * the keyboard's return key should say what Enter does here.
 */
export function plainTextInput(input, { enterKeyHint = 'done' } = {}) {
  if (!input || typeof input.setAttribute !== 'function') return input;
  input.setAttribute('autocapitalize', 'off');
  input.setAttribute('autocorrect', 'off');
  input.setAttribute('autocomplete', 'off');
  input.setAttribute('spellcheck', 'false');
  if (enterKeyHint) input.setAttribute('enterkeyhint', enterKeyHint);
  return input;
}

// REG-UI-IME: rebuilding a virtual list on each conversion candidate lost
// the user's place (tests/ui/design-refresh.browser.mjs). Some keyboards
// send a final input after compositionend, others send only compositionend.
export function bindIndexSearch(field, run, delay, { eagerWholeInput = false } = {}) {
  let timer;
  let composing = false;
  let revision = 0;
  let previous = field.value;
  const cancel = () => { clearTimeout(timer); revision++; };
  const schedule = (whole = false) => {
    cancel();
    previous = field.value;
    // REG-INDEX-INPUT-TURN (tests/ui/index-view.test.mjs): re-entering
    // setPosterImage paid the typing timer even with a warm index. Coalesce
    // complete edits in this turn, still allowing Enter or disposal to cancel.
    if (whole) {
      const current = revision;
      queueMicrotask(() => { if (revision === current) run(); });
    } else {
      timer = setTimeout(run, delay); // clock-ok: debounce typing in the index
    }
  };
  field.addEventListener('compositionstart', () => { composing = true; cancel(); });
  field.addEventListener('compositionend', () => { composing = false; schedule(); });
  field.addEventListener('input', event => {
    if (composing || event.isComposing) return;
    const value = field.value;
    schedule(eagerWholeInput && value.length > 1 && (
      !previous || previous === value || event.inputType === 'insertFromPaste' || event.inputType === 'insertFromDrop'
    ));
  });
  return { cancel, get composing() { return composing; } };
}

const isJa = () => {
  const rootLang = uiRoot()?.lang;
  if (rootLang) return String(rootLang).toLowerCase().startsWith('ja');
  return i18nIsJa();
};

/*
 * Plain-language text for the machine reason codes that analysis layers return
 * (`function-end-unproven`, ...). Screens used to print the bare code as the
 * whole explanation; the code is still shown, small, under this sentence.
 */
const REASONS = {
  'function-end-unproven': [
    'この関数の終了位置を確定できなかったため、未確定の範囲は解析していません。命令は「コード」画面で直接確認できます。',
    'The end of this function could not be proven, so Hex does not analyse beyond it. You can still read its instructions in Code.',
  ],
  'unverified-function-range': [
    'この関数の範囲を確認できませんでした。命令は「コード」画面で直接確認できます。',
    'The range of this function could not be verified. You can still read its instructions in Code.',
  ],
  'function-range-unavailable': [
    'この関数の範囲がまだ確定していません。解析完了後に再確認するか、「コード」画面で直接確認してください。',
    'The range of this function is not known yet. You can still read its instructions in Code.',
  ],
  'invalid-function-range': [
    'この関数の範囲情報が不正です。命令は「コード」画面で直接確認できます。',
    'The range recorded for this function is invalid. You can still read its instructions in Code.',
  ],
  'function-symbol-missing': [
    'このアドレスには関数が見つかりません。索引から別の関数を選択してください。',
    'No function starts at this address. Pick a function from Explorer.',
  ],
  'function-start-not-executable': [
    'このアドレスは実行可能領域の外にあります。コード領域内のアドレスを指定してください。',
    'This address is outside any executable region.',
  ],
  'evidence-store-unavailable': [
    '「調べる」で目的を入力してください。',
    'Enter a goal in Investigate.',
  ],
  'evidence-target-invalid': [
    '根拠を探す対象が不正です。別の項目を選択して再試行してください。',
    'The evidence target is invalid.',
  ],
  'analysis-product-snapshot-stale': [
    '表示の途中で解析結果が更新されました。もう一度開いてください。',
    'The analysis changed while this was loading. Open it again.',
  ],
  'investigation-analysis-binding-changed': [
    '表示の途中で別のファイルまたは解析結果に切り替わりました。もう一度お試しください。',
    'The active binary or analysis changed while this was running. Please try again.',
  ],
  'analysis-product-function-id-invalid': [
    '関数のアドレスが不正です。有効なアドレスを指定してください。',
    'The function address is invalid.',
  ],
  'swift-metadata-incomplete': [
    'Swiftの型情報は一部のみ取得できました。',
    'Only part of the Swift type information was available.',
  ],
  'result-limit': [
    '表示件数の上限に達したため、一部の結果のみ表示しています。条件を絞ると目的の項目を見つけやすくなります。',
    'Reached the display limit, so only part of the results are shown. Narrow your query to find specific matches.',
  ],
  'function-discovery-incomplete': [
    '関数検出がまだ完了していません。完了後に再確認すると件数が増える場合があります。',
    'Not all functions have been discovered yet.',
  ],
  'function-discovery-byte-budget': [
    '実行領域のサイズが解析上限を超えたため、関数検出を保留しました。',
    'Function discovery was deferred because the executable regions exceed the scan size limit.',
  ],
  'platform-function-discovery-not-exhaustive': [
    'ファイルのメタデータから関数の開始位置を取得しました。ほかにも関数が存在する可能性があります。',
    'Function starts came from file metadata. Additional functions may be missing.',
  ],
  'unsupported-program-analysis': [
    'このバイナリではプログラム全体の呼び出しと参照の解析に対応していません。',
    'Whole-program call and reference analysis is unavailable for this binary.',
  ],
  'function-scan-budget': [
    '一度に調べる関数数の上限に達したため、途中までの結果を表示しています。',
    'Reached the function scan limit, so partial results are shown.',
  ],
  'function-filter-page-bounded': [
    '現在のページ範囲内のみを絞り込んで表示しています。全体を探す場合は条件を変えるか検索機能を使用してください。',
    'Filtering is bounded to the current page window.',
  ],
  'analysis-query-binary-unbound': [
    'ファイルが開かれていないため、解析結果を表示できません。前回のファイルを開くか、新しくバイナリを選択してください。',
    'No binary is currently loaded, so analysis results cannot be shown. Open your previous file or choose a binary.',
  ],
  'x86-display-experimental': [
    'x86_64 の疑似Cは試験対応です。レジスタやスタック操作が残る場合があります。型や呼び出しの引数はアセンブリで確認してください。',
    'Experimental x86_64 output can show registers and stack operations. Check types and call arguments against the assembly.',
  ],
  'x86-display-limit': [
    'x86_64 の疑似Cは 32 KiB までの関数に対応しています。',
    'The x86_64 decompiler accepts functions up to 32 KiB.',
  ],
  'x86-display-image': [
    'x86_64 の疑似Cにはリンク済みの 64 ビットバイナリと対応する呼び出し規約が必要です。',
    'The x86_64 decompiler needs a linked 64-bit image with a supported calling convention.',
  ],
  'x86-display-decode': [
    'この関数を最後まで疑似Cに変換できませんでした。アセンブリで確認してください。',
    'The x86_64 engine could not decompile the whole function. You can read it in Assembly.',
  ],
  'arm64-display-rejected': [
    'この関数は、疑似Cに正しく直せない命令や値の受け渡しを含むため、表示を止めました。アセンブリで確認できます。',
    'This function has an instruction or a value transfer that could not be turned into correct pseudo-C. You can read it in Assembly.',
  ],
  'arm64-display-data': [
    'この範囲の先頭は命令として読めません。関数ではなく、コード領域に置かれた定数表などのデータの可能性が高いです。アセンブリで中身を確認してください。',
    'This range does not start with an instruction. It is probably data in the code section, such as a table of constants, and not a function. Check its contents in Assembly.',
  ],
  'arm64-display-limit': [
    'この関数は大きすぎて、解析エンジンが使えるメモリ（80 MB）に収まりません。アセンブリかフローで、読みたい部分を選んで確認してください。',
    'This function is too large for the memory that the analysis engine may use (80 MB). Read the part you need in Assembly or Flow.',
  ],
  'arm64-engine-failed': [
    '解析エンジンを実行できず、疑似Cを作れませんでした。もう一度開くか、ページを再読み込みしてください。',
    'The analysis engine could not run, so there is no pseudo-C. Open the function again or reload the page.',
  ],
  'macho-object-relocations-unapplied': [
    'この Mach-O オブジェクトの関数にはリンク前のリロケーションがあります。アセンブリで確認するか、リンク済みのバイナリを開いてください。',
    'This Mach-O object function has unapplied relocations. Inspect it in Assembly or open the linked binary.',
  ],
  'per-function-budget-exceeded': [
    'この関数は規模が大きいため、解析の計算上限に達しました。一部のみ表示しています。',
    'This function is large and reached the per-function analysis budget. Partial results are shown.',
  ],
  'strings-partial': [
    '文字列の走査は未完了です。未走査の範囲にも候補がある可能性があります。',
    'String scanning is incomplete. Unscanned regions may contain matches.',
  ],
  'input-budget': [
    '読み取り上限に達したため、ここまでの結果を表示しています。対象範囲を絞ると詳細を確認できます。',
    'Reached the input limit for this pass; showing results found so far.',
  ],
  'result-budget': [
    '収集件数の上限に達したため、一部の結果のみ表示しています。条件を絞って再検索してください。',
    'Reached the collection limit for this pass; showing partial results.',
  ],
  'heap-budget': [
    'メモリ上限に達したため、一部の結果のみ表示しています。他のタブや一覧を閉じて再試行してください。',
    'Reached the memory limit for this pass; showing partial results.',
  ],
  'backend-partial': [
    '読み取れなかった範囲があるため、一部の結果のみ表示しています。ファイル破損や範囲外参照の可能性があります。',
    'Some ranges could not be read; showing partial results.',
  ],
  'backend-malformed': [
    '一部の読み取り結果が無効だったため、確認できた結果のみ表示しています。',
    'Some reads returned invalid data; showing only verified results.',
  ],
  'strings-read-failed': [
    '補助の文字列検索で読み取れなかった範囲があります。結果が不完全な可能性があります。',
    'The supplemental string search could not read some ranges.',
  ],
  'program-partial': [
    '呼び出し関係の解析が未完了です。完了後に再確認してください。',
    'Call graph analysis is still in progress.',
  ],
  'functions-partial': [
    '関数一覧の走査が未完了です。完了後に再確認してください。',
    'Function list scanning is still in progress.',
  ],
  'budget-exhausted': [
    '探索上限に達したため、ここまでの結果を表示しています。条件や対象範囲を絞って再実行してください。',
    'Reached the search budget; showing results found so far.',
  ],
  'increase-shapes-capped': [
    '構造候補は、加算して書き戻す箇所の一部（上限付きの抽出）から生成しています。用途の確定根拠ではなく、確認済みの一致結果には影響しません。',
    'Structural leads come from a bounded sample of add-and-write-back sites. They are not evidence of purpose, and confirmed matches are unaffected.',
  ],
  'scan-budget': [
    '走査上限に達したため、途中までの結果を表示しています。条件を絞って再実行してください。',
    'Reached the scan budget; showing partial results.',
  ],
  'function-budget': [
    '対象関数数の上限に達したため、一部の関数のみ処理しました。範囲を絞って再実行してください。',
    'Reached the function count limit; only a subset of functions was processed.',
  ],
  'aborted': [
    '解析は中断されました。必要な場合は再実行してください。',
    'Analysis was cancelled.',
  ],
};

const REASON_CODE = /^[a-z][a-z0-9]*(?:[-_][a-z0-9]+)+$/;

export function normalizeStatusCode(code) {
  const raw = String(code ?? '').trim();
  if (!raw) return '';
  if (Object.hasOwn(REASONS, raw)) return raw;
  const colonIdx = raw.lastIndexOf(':');
  if (colonIdx > 0) {
    const suffix = raw.slice(colonIdx + 1).trim();
    if (Object.hasOwn(REASONS, suffix)) return suffix;
  }
  return raw;
}

/** Plain-language explanation for a known reason code, or null. */
export function reasonText(code) {
  const key = normalizeStatusCode(code);
  const entry = Object.hasOwn(REASONS, key) ? REASONS[key] : null;
  return entry ? (isJa() ? entry[0] : entry[1]) : null;
}

/** Collapsible details block for raw internal status/error codes. */
export function statusCodeDetails(codes) {
  const rawList = (Array.isArray(codes) ? codes : [codes])
    .map((item) => String(item ?? '').trim())
    .filter(Boolean);
  const unique = [...new Set(rawList)];
  if (!unique.length) return null;
  const details = h('details', 'ui-status-details');
  details.append(h('summary', null, isJa() ? '詳細情報' : 'Details'));
  const code = h('code', 'ui-state-code', unique.join(', '));
  code.title = isJa() ? '内部エラーコード' : 'Internal reason code';
  details.append(code);
  return details;
}

/**
 * Status notice with collapsible details and optional continuation button.
 * @param {string|string[]} codes
 * @param {{actionLabel?: string, onAction?: ()=>void, lead?: string}} [options]
 */
export function statusNotice(codes, { actionLabel, onAction, lead = '' } = {}) {
  const rawList = (Array.isArray(codes) ? codes : [codes])
    .map((item) => String(item ?? '').trim())
    .filter(Boolean);
  const uniqueRaw = [...new Set(rawList)];
  const messages = [];
  const seenMsg = new Set();
  for (const raw of uniqueRaw) {
    const plain = reasonText(raw);
    const msg = plain || (REASON_CODE.test(raw)
      ? (isJa() ? '一部の処理が完了していないか、上限に達しました。条件を絞るか再試行してください。' : 'Part of the analysis is incomplete or reached a limit.')
      : raw);
    if (msg && !seenMsg.has(msg)) {
      seenMsg.add(msg);
      messages.push(msg);
    }
  }
  const root = h('div', 'ui-partial-note ui-status-notice');
  root.setAttribute('role', 'status');
  const mainText = [lead, ...messages].filter(Boolean).join(' ');
  if (mainText) root.append(h('p', 'ui-status-message', mainText));
  if (typeof onAction === 'function') {
    const label = actionLabel || (isJa() ? '続きを調べる' : 'Continue scanning');
    root.append(uiButton(label, { cls: 'ui-secondary-action ui-status-action', onClick: onAction }));
  }
  const internalCodes = uniqueRaw.filter((raw) => {
    const norm = normalizeStatusCode(raw);
    return Object.hasOwn(REASONS, norm) || REASON_CODE.test(norm);
  });
  if (internalCodes.length) {
    const details = statusCodeDetails(internalCodes);
    if (details) root.append(details);
  }
  return root;
}

function appendStateText(root, text) {
  if (text == null || text === '') return;
  const raw = String(text).trim();
  const norm = normalizeStatusCode(raw);
  if (!REASON_CODE.test(raw) && !Object.hasOwn(REASONS, norm)) {
    root.append(h('p', 'ui-state-text', raw));
    return;
  }
  const plain = reasonText(raw);
  root.append(h('p', 'ui-state-text', plain || (isJa() ? '処理の一部が完了していないか、制限に達しました。条件を絞るか再試行してください。' : 'The operation could not complete or reached a limit.')));
  const details = statusCodeDetails(raw);
  if (details) root.append(details);
}

export function h(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = String(text);
  return node;
}

/** @param {(offset: number) => void} [restoreScroll] For views that load content asynchronously. */
export function wrapRouteView(view, routeHost, restoreScroll = null) {
  const originalGet = view.getState;
  return {
    ...view,
    getState: () => ({ ...(originalGet ? originalGet() : {}), routeScroll: routeHost.scrollTop }),
    restoreState: (state) => {
      view.restoreState?.(state);
      const offset = Number(state?.routeScroll) || 0;
      if (restoreScroll) restoreScroll(offset);
      else routeHost.scrollTop = offset;
    },
  };
}

/* After a route renders, move focus to the route host on the next frame so
   screen readers announce the new screen. Skip it when focus has already been
   placed inside the new screen (a restored control, a user's Tab or click):
   taking it back to the host one frame later dropped keyboard users out of
   the control they were on, e.g. a settings radio group mid-arrow-key. */
export function focusRouteHostSoon(routeHost) {
  if (!routeHost || typeof requestAnimationFrame !== 'function') return;
  requestAnimationFrame(() => {
    if (!routeHost.isConnected) return;
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    if (active && active !== routeHost && routeHost.contains?.(active)) return;
    routeHost.focus({ preventScroll: true });
  });
}

/**
 * @param {string} label
 * @param {{ cls?: string, ariaLabel?: string, pressed?: boolean|null, onClick?: (event: any) => void, icon?: string|null, iconOnly?: boolean }} [options]
 * `icon` names a shared line icon. With `iconOnly` the label is the text
 * fallback for hosts that cannot draw SVG, so pass `ariaLabel` as well.
 */
export function uiButton(label, { cls = '', ariaLabel, pressed, onClick, icon = null, iconOnly = false } = {}) {
  const glyph = icon ? lineIcon(icon, { size: 20 }) : null;
  const node = h('button', cls, glyph ? null : label);
  if (glyph) {
    node.append(glyph);
    if (!iconOnly && label != null) node.append(h('span', null, label));
  }
  node.type = 'button';
  if (ariaLabel) node.setAttribute('aria-label', ariaLabel);
  if (pressed != null) node.setAttribute('aria-pressed', String(!!pressed));
  if (onClick) node.addEventListener('click', onClick);
  return node;
}

let noteCount = 0;
const openNotes = [];

/**
 * A note the reader can ask for: how a number was counted, what a view cannot
 * prove. The words stay out of the page until the button is pressed, and are
 * read out as the button's description. Something that changes what the reader
 * should do next does not belong here: say it where the action is.
 *
 * @param {string | string[]} words one string for each paragraph
 * @param {{ label?: string, warning?: boolean }} [options]
 */
export function noteButton(words, { label = isJa() ? '補足' : 'About this', warning = false } = {}) {
  const wrap = h('span', 'ui-note');
  const button = h('button', warning ? 'ui-note-button is-warning' : 'ui-note-button');
  button.type = 'button';
  button.append(lineIcon('info', { size: 17 }) || '');
  button.setAttribute('aria-label', label);
  button.setAttribute('aria-expanded', 'false');
  const note = h('div', 'ui-note-popover');
  note.id = `ui-note-${++noteCount}`;
  note.append(...[words].flat().filter(Boolean).map(text => h('p', null, text)));
  button.setAttribute('aria-controls', note.id);
  // #10283: UNKNOWN prepends its evidence and score even when a base paragraph
  // exists. Keep IDs stable when a region gains a control and drops out of the
  // description (design-refresh.browser.mjs, issue-bainary-L5-evidence-tab.test.mjs).
  let nextTextId = 0;
  const controls = 'button, input, select, textarea, a[href], area[href], summary, [role], [tabindex], [contenteditable], [controls], iframe';
  const describe = () => {
    const text = [...note.children].filter(child =>
      (['P', 'UL', 'OL'].includes(child.tagName) ||
        (child.tagName === 'DIV' && child.classList?.contains('ui-role-reasons'))) &&
      !child.matches?.(controls) && !child.querySelector(controls));
    for (const child of text) if (!child.id) child.id = `${note.id}-text-${nextTextId++}`;
    if (text.length) button.setAttribute('aria-describedby', text.map(p => p.id).join(' '));
    else button.removeAttribute?.('aria-describedby');
  };
  describe();
  if (typeof MutationObserver === 'function') {
    new MutationObserver(describe).observe(note, {
      childList: true, subtree: true,
      attributeFilter: ['class', 'href', 'role', 'tabindex', 'contenteditable', 'controls'],
    });
  } else {
    // Callers finish assembling the disclosure immediately after noteButton returns.
    queueMicrotask(describe);
  }
  const layer = typeof note.showPopover === 'function';
  if (layer) note.setAttribute('popover', 'auto'); else note.hidden = true;
  const isOpen = () => layer ? note.matches(':popover-open') : !note.hidden;
  // REG-UI-NOTE: keep the whole note in the visible viewport, even if scroll,
  // the keyboard or resizing changes it after the popover has been opened.
  const place = () => {
    const vv = window.visualViewport;
    const x = vv?.offsetLeft ?? 0, y = vv?.offsetTop ?? 0;
    const width = vv?.width ?? innerWidth, height = vv?.height ?? innerHeight;
    const margin = 12;
    note.style.boxSizing = 'border-box';
    note.style.maxWidth = `min(340px, ${Math.max(1, width - 2 * margin)}px)`;
    note.style.maxHeight = `${Math.max(1, height - 2 * margin)}px`;
    note.style.overflowY = 'auto';
    const at = button.getBoundingClientRect();
    const box = note.getBoundingClientRect();
    const left = Math.max(x + margin, Math.min(at.left + at.width / 2 - box.width / 2, x + width - box.width - margin));
    const below = at.bottom + 4;
    const preferred = below + box.height > y + height - margin ? at.top - box.height - 4 : below;
    const top = Math.max(y + margin, Math.min(preferred, y + height - box.height - margin));
    note.style.left = `${Math.round(left)}px`;
    note.style.top = `${Math.round(top)}px`;
  };
  const owner = { isOpen: () => wrap.isConnected && isOpen() };
  let listening = null, frame = 0, resizeObserver = null, detachObserver = null;
  const stopListening = () => {
    listening?.abort();
    listening = null;
    const index = openNotes.indexOf(owner);
    if (index !== -1) openNotes.splice(index, 1);
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    resizeObserver?.disconnect();
    resizeObserver = null;
    detachObserver?.disconnect();
    detachObserver = null;
  };
  const schedulePlace = () => {
    if (!frame) frame = requestAnimationFrame(() => {
      frame = 0;
      if (wrap.isConnected && isOpen()) place();
      else stopListening();
    });
  };
  const sync = () => {
    const open = isOpen();
    button.setAttribute('aria-expanded', String(open));
    if (!open) { stopListening(); return; }
    place();
    if (listening || !wrap.isConnected) return;
    openNotes.push(owner);
    listening = new AbortController();
    const { signal } = listening;
    window.addEventListener('resize', schedulePlace, { signal });
    document.addEventListener('scroll', schedulePlace, { capture: true, signal });
    window.visualViewport?.addEventListener('resize', schedulePlace, { signal });
    window.visualViewport?.addEventListener('scroll', schedulePlace, { signal });
    if (typeof ResizeObserver === 'function') {
      resizeObserver = new ResizeObserver(schedulePlace);
      resizeObserver.observe(note);
      resizeObserver.observe(button);
    }
    if (typeof MutationObserver === 'function') {
      detachObserver = new MutationObserver(() => {
        if (!wrap.isConnected) stopListening();
      });
      detachObserver.observe(document, { childList: true, subtree: true });
    }
    // Product keyboard shortcuts listen on document in capture phase. A
    // note above a sheet must consume Escape before closing that sheet.
    window.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      // A background note must not consume a foreground dialog's Escape.
      const layerSelector = 'dialog[open], [aria-modal="true"], [role="dialog"], [role="alertdialog"], .sheet:not(.parked), .dialog, .hex-modal:not([data-open="false"]), .menu';
      const inactiveSelector = '[hidden], [inert], [aria-hidden="true"], .sheet.parked, [data-open="false"]';
      const activeLayer = event.composedPath().find(el => el instanceof Element && el.matches(layerSelector));
      if (wrap.closest(inactiveSelector) ||
          (activeLayer instanceof Element && !activeLayer.contains(wrap))) return;
      // Sheets/alerts can mount synchronously and move focus on the next frame.
      // Use the live overlay order too, not just the stale key target.
      const visibleLayers = [...document.querySelectorAll(layerSelector)].filter(el =>
        !el.closest(inactiveSelector) && el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden');
      const topLayer = visibleLayers.findLast(el => el.matches('.menu')) ??
        visibleLayers.findLast(el => el.matches('dialog[open], .dialog, [role="alertdialog"]')) ??
        visibleLayers.at(-1);
      if (topLayer && !topLayer.contains(wrap)) return;
      let top = openNotes.length - 1;
      while (top >= 0 && !openNotes[top].isOpen()) top--;
      if (openNotes[top] !== owner) return;
      const focusInside = wrap.contains(document.activeElement);
      if (layer) note.hidePopover(); else note.hidden = true;
      sync();
      if (focusInside) button.focus();
      event.preventDefault();
      event.stopPropagation();
    }, { capture: true, signal });
    if (!layer) {
      document.addEventListener('click', event => {
        if (!event.composedPath().includes(wrap)) { note.hidden = true; sync(); }
      }, { capture: true, signal });
    }
  };
  note.addEventListener('toggle', sync);
  // The button must not close the note on pointerdown and open it again on click.
  // A cancelled pointer must not swallow a later keyboard click.
  let wasOpen = false;
  button.addEventListener('pointerdown', () => { wasOpen = isOpen(); });
  button.addEventListener('pointercancel', () => { wasOpen = false; });
  button.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    const closeFromPointer = event.detail > 0 && wasOpen;
    wasOpen = false;
    if (!layer) {
      note.hidden = !note.hidden;
    } else if (closeFromPointer) {
      if (isOpen()) note.hidePopover();
    } else {
      note.togglePopover();
    }
    sync();
  });
  wrap.append(button, note);
  return wrap;
}

export function screen(title, { subtitle, actions, id } = {}) {
  const root = h('section', 'ui-screen');
  if (id) root.dataset.screen = id;
  const head = h('header', 'ui-screen-head');
  const copy = h('div', 'ui-screen-head-copy');
  const heading = h('h1', 'ui-screen-title', title);
  copy.append(heading);
  if (subtitle) copy.append(h('p', 'ui-screen-subtitle', subtitle));
  head.append(copy);
  if (actions) head.append(actions);
  const body = h('div', 'ui-screen-body');
  root.append(head, body);
  return { root, head, body, heading };
}

/* Function workspace: the view tabs share the heading row (title · tabs ·
   actions) so the code starts near the top of the screen. Falls back to the
   body when the host cannot place it (minimal DOMs in tests). */
export function placeWorkspaceTabs(s, tabbar) {
  const rail = tabRail(tabbar);
  try {
    const actions = typeof s.head.querySelector === 'function' ? s.head.querySelector('.ui-screen-actions') : null;
    s.head.classList?.add?.('ui-workspace-head');
    if (actions && typeof s.head.insertBefore === 'function') s.head.insertBefore(rail, actions);
    else if (typeof s.head.append === 'function') s.head.append(rail);
    else s.body.append(rail);
  } catch {
    s.body.append(rail);
  }
  return tabbar;
}

// REG-UI-RAIL: a fade after “Calls” gave no indication of the hidden
// Evidence and Runtime tabs. Keep paging controls outside the ARIA tablist.
export function tabRail(tabs) {
  const rail = h('div', 'ui-tab-rail');
  rail.dataset.label = tabs.getAttribute?.('aria-label') || '';
  const arrow = (forward) => uiButton(forward ? '›' : '‹', {
    cls: forward ? 'ui-tab-forward' : 'ui-tab-back',
    ariaLabel: forward ? (isJa() ? '右のタブを表示' : 'Show tabs to the right')
      : (isJa() ? '左のタブを表示' : 'Show tabs to the left'),
    onClick: () => { tabs.scrollLeft += (forward ? 1 : -1) * Math.max(44, tabs.clientWidth - 92); },
  });
  rail.append(arrow(false), tabs, arrow(true));
  return rail;
}

export function updateScreenTitle(root) {
  const heading = root?.querySelector('.ui-screen-title')?.textContent;
  const selected = root?.querySelector('[role="tab"][aria-selected="true"]')?.textContent;
  document.title = [heading || (isJa() ? 'コード' : 'Code'), selected, 'Hex'].filter(Boolean).join(' — ');
}

export function tabPanel(tabbar, cls) {
  const root = h('div', cls);
  const selected = tabbar?.querySelector?.('[aria-selected="true"]') || null;
  const controls = selected?.getAttribute?.('aria-controls');
  if (controls) root.id = controls;
  root.setAttribute('role', 'tabpanel');
  if (selected?.id) root.setAttribute('aria-labelledby', selected.id);
  root.tabIndex = 0;
  return root;
}

/**
 * @param {unknown} title
 * @param {{ subtitle?: unknown, className?: string }} [options]
 */
export function card(title, { subtitle, className = '' } = {}) {
  const root = h('section', ('ui-card ' + className).trim());
  if (title) root.append(h('h2', 'ui-card-title', title));
  if (subtitle) root.append(h('p', 'ui-card-subtitle', subtitle));
  const body = h('div', 'ui-card-body');
  root.append(body);
  return { root, body };
}

export function emptyState(title, text, action) {
  const root = h('div', 'ui-state ui-empty-state');
  root.append(h('strong', 'ui-state-title', title));
  appendStateText(root, text);
  if (action) root.append(action);
  return root;
}

export function loadingState(text = isJa() ? '読み込み中…' : 'Loading…') {
  const root = h('div', 'ui-state ui-loading-state');
  root.setAttribute('role', 'status');
  root.setAttribute('aria-live', 'polite');
  const spinner = h('span', 'ui-spinner');
  spinner.setAttribute('aria-hidden', 'true');
  root.append(spinner, h('span', 'ui-loading-label', text));
  return root;
}

/**
 * The text of a loadingState(), for progress updates. REG-UI-LOADING-LABEL: the
 * string search looked for a `.ui-state-text` that loadingState() never had, so
 * its progress never showed. Test: tests/ui/explicit-dom-anchors.test.mjs.
 */
export function loadingLabel(root) {
  return root?.querySelector?.('.ui-loading-label') || null;
}

export function errorState(title, text, action) {
  const root = h('div', 'ui-state ui-error-state');
  root.setAttribute('role', 'alert');
  root.append(h('strong', 'ui-state-title', title));
  appendStateText(root, text);
  if (action) root.append(action);
  return root;
}

const EVIDENCE = {
  confirmed: ['Confirmed', '確認済み'],
  likely: ['Likely', '可能性が高い'],
  unverified: ['Unverified', '未確認'],
  contradicted: ['Contradicted', '矛盾あり'],
};

export function evidenceBadge(status, { ja = isJa(), detail } = {}) {
  const key = typeof status === 'string' && Object.hasOwn(EVIDENCE, status) ? status : 'unverified';
  const node = h('span', 'evidence-badge evidence-' + key, ja ? EVIDENCE[key][1] : EVIDENCE[key][0]);
  node.dataset.evidence = key;
  node.setAttribute('aria-label', (ja ? EVIDENCE[key][1] : EVIDENCE[key][0]) + (detail ? ': ' + detail : ''));
  return node;
}

export function tabs(items, active, onChange, { orientation = 'horizontal', label, panelId } = {}) {
  const root = h('div', 'ui-tabs');
  root.setAttribute('role', 'tablist');
  if (label) root.setAttribute('aria-label', label);
  // REG-UI-TABS-REPLACEMENT-KEY: names this tab bar, so focus finds its rebuilt
  // copy even when the new screen has another tab bar before it.
  // Test: tests/ui/explicit-dom-anchors.test.mjs.
  const key = String(panelId || label || '');
  root.dataset.tabsKey = key;
  root.setAttribute('aria-orientation', orientation === 'vertical' ? 'vertical' : 'horizontal');
  const buttons = [];
  const activate = (index, { focus = true } = {}) => {
    const button = buttons[index];
    const item = items[index];
    if (!button || !item || button.disabled) return;
    const focusHost = root.closest?.('main, [role="dialog"]') || root.parentElement;
    if (typeof onChange === 'function') onChange(item.id);
    if (focus) {
      if (root.isConnected !== false) button.focus({ preventScroll: true });
      else if (focusHost?.isConnected) {
        // Product navigation replaces the tab bar synchronously. Move focus
        // to its replacement after the route host's own focus callback.
        requestAnimationFrame(() => {
          const replacement = [...focusHost.querySelectorAll('[role="tablist"]')]
            .find((node) => node.dataset.tabsKey === key);
          replacement?.querySelector('[aria-selected="true"]')?.focus({ preventScroll:true });
        });
      }
    }
  };
  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    const selected = item.id === active;
    const labelText = !isJa() && item.labelEn ? item.labelEn : item.label;
    const b = uiButton(labelText, {
      cls: 'ui-tab' + (selected ? ' active' : ''),
      onClick: () => activate(index, { focus: false }),
    });
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', String(selected));
    b.tabIndex = selected ? 0 : -1;
    if (item.disabled) b.disabled = true;
    if (item.tabId || panelId) b.id = String(item.tabId || `${panelId}-${item.id}-tab`);
    /* A tab with `route` opens another screen instead of a panel here, so it
       controls no panel and is never activated by arrow keys alone. */
    if (item.route) b.dataset.route = String(item.route);
    else if (item.panelId || panelId) b.setAttribute('aria-controls', String(item.panelId || panelId));
    buttons.push(b);
    root.append(b);
  }
  root.addEventListener('keydown', (event) => {
    const current = buttons.indexOf(document.activeElement);
    if (current < 0) return;
    const vertical = orientation === 'vertical';
    const previousKey = vertical ? 'ArrowUp' : 'ArrowLeft';
    const nextKey = vertical ? 'ArrowDown' : 'ArrowRight';
    let target = null;
    if (event.key === 'Home') target = firstEnabled(buttons);
    else if (event.key === 'End') target = lastEnabled(buttons);
    else if (event.key === previousKey) target = nextEnabled(buttons, current, -1);
    else if (event.key === nextKey) target = nextEnabled(buttons, current, 1);
    if (target == null || target < 0) return;
    event.preventDefault();
    // Manual activation for a tab that leaves this screen: arrows only move
    // focus there; Enter/Space or a click opens it.
    if (items[target]?.route) buttons[target].focus({ preventScroll: true });
    else activate(target);
  });
  return scrollStrip(root);
}

/*
 * A horizontally scrolling strip of tabs: keeps the active item in view (it
 * used to sit clipped off the right edge on phones) and marks the clipped edges
 * so CSS can fade them as a "scroll for more" cue.
 */
export function scrollStrip(root, activeSelector = '.active, [aria-selected="true"]') {
  const update = () => {
    const max = root.scrollWidth - root.clientWidth;
    root.classList.toggle('can-scroll-left', max > 1 && root.scrollLeft > 1);
    root.classList.toggle('can-scroll-right', max > 1 && root.scrollLeft < max - 1);
  };
  const reveal = () => {
    if (!root.isConnected) return;
    const active = root.querySelector(activeSelector);
    if (active) {
      const box = root.getBoundingClientRect();
      const item = active.getBoundingClientRect();
      const left = item.left - box.left + root.scrollLeft;
      const right = left + item.width;
      const inset = root.parentElement?.classList.contains('ui-tab-rail') ? 44 : 24;
      if (left < root.scrollLeft + inset) root.scrollLeft = Math.max(0, left - inset);
      else if (right > root.scrollLeft + root.clientWidth - inset) root.scrollLeft = right - root.clientWidth + inset;
    }
    update();
  };
  root.addEventListener('scroll', update, { passive: true });
  update();
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(reveal);
  let observer = null;
  if (typeof ResizeObserver === 'function') {
    observer = new ResizeObserver(update);
    observer.observe(root);
  }
  root.disposeScrollStrip = () => {
    root.removeEventListener('scroll', update);
    observer?.disconnect?.();
    observer = null;
  };
  return root;
}

function firstEnabled(buttons) { return buttons.findIndex((button) => !button.disabled); }
function lastEnabled(buttons) {
  for (let index = buttons.length - 1; index >= 0; index--) if (!buttons[index].disabled) return index;
  return -1;
}
function nextEnabled(buttons, start, direction) {
  if (!buttons.length) return -1;
  for (let step = 1; step <= buttons.length; step++) {
    const index = (start + direction * step + buttons.length) % buttons.length;
    if (!buttons[index].disabled) return index;
  }
  return -1;
}

export function sectionTitle(title, detail) {
  const wrap = h('div', 'ui-section-heading');
  wrap.append(h('h2', null, title));
  if (detail) wrap.append(h('span', null, detail));
  return wrap;
}

/**
 * @param {{
 *   title?: unknown,
 *   subtitle?: unknown,
 *   meta?: unknown,
 *   badge?: unknown,
 *   action?: unknown,
 *   onClick?: ((event: Event) => unknown) | null,
 *   mono?: boolean,
 *   icon?: unknown,
 * }} [options]
 */
export function listRow({ title, subtitle, meta, badge, action, onClick, mono = false, icon = null } = {}) {
  const interactive = typeof onClick === 'function';
  const useButton = interactive && !action;
  const tag = useButton ? 'button' : 'div';
  const row = h(tag, 'ui-list-row' + (mono ? ' mono' : ''));
  if (useButton) {
    row.type = 'button';
    row.addEventListener('click', onClick);
  } else if (interactive) {
    row.setAttribute('role', 'button');
    row.tabIndex = 0;
    row.addEventListener('click', onClick);
    row.addEventListener('keydown', (event) => {
      if (event.target !== row) return;
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        onClick(event);
      }
    });
  }
  const main = h('span', 'ui-list-row-main');
  main.append(h('strong', 'ui-list-row-title', title));
  if (subtitle) main.append(h('span', 'ui-list-row-subtitle', subtitle));
  const glyph = icon ? lineIcon(icon, { size: 20, cls: 'ui-list-row-icon' }) : null;
  if (glyph) row.append(glyph);
  row.append(main);
  const tail = h('span', 'ui-list-row-tail');
  if (badge) tail.append(badge);
  if (meta) tail.append(h('span', 'ui-list-row-meta', meta));
  if (action) tail.append(action);
  if (interactive) tail.append(h('span', 'ui-chevron', '›'));
  if (tail.childNodes.length) row.append(tail);
  return row;
}

function validLazySource(value) {
  return value && !Array.isArray(value) && Number.isSafeInteger(value.length) && value.length >= 0 && typeof value.itemAt === 'function';
}

function sourceLength(value) {
  if (Array.isArray(value)) return value.length;
  if (validLazySource(value)) return value.length;
  return 0;
}

function sourceItem(value, index) {
  return Array.isArray(value) ? value[index] : value.itemAt(index);
}

/*
 * Windowed list: only visible rows exist in the DOM.
 *
 * `items` may be a normal Array or a lazy source `{ length, itemAt(index) }`.
 * The latter is important for 100k–300k function indexes on iPad: the UI can
 * expose every function without first allocating one JS object per function.
 */
const MAX_SPACER_HEIGHT = 1_000_000;

function cappedMetrics(length, rowHeight, height, spacerHeight = MAX_SPACER_HEIGHT) {
  return {
    maxScroll: Math.max(0, spacerHeight - height),
    maxVirtualRow: Math.max(0, length - height / rowHeight),
  };
}

let nextVirtualListId = 0;

export class VirtualList {
  /** @param {{ items?: any, rowHeight?: number, measureRowHeight?: () => number, overscan?: number, dense?: boolean, renderRow?: (item: any, index: number) => any, ariaLabel?: string }} [options] */
  constructor({ items = [], rowHeight = 60, measureRowHeight, overscan = 6, dense = false, renderRow, ariaLabel = isJa() ? '一覧' : 'List' } = {}) {
    this.items = items;
    this.measureRowHeight = measureRowHeight;
    // `dense` is for lists that only a mouse reaches (see dense-rows.js);
    // every other row stays a full touch target.
    const minimum = dense ? 20 : 44;
    this.rowHeight = Number.isFinite(Number(rowHeight)) ? Math.max(minimum, Number(rowHeight)) : minimum;
    const rawOverscan = Number(overscan);
    this.overscan = Number.isFinite(rawOverscan) ? Math.max(0, Math.min(100, Math.floor(rawOverscan))) : 6;
    this.renderRow = renderRow;
    this.rowIdPrefix = `ui-virtual-${++nextVirtualListId}-row-`;
    this.root = h('div', 'ui-virtual-list');
    this.root.setAttribute('role', 'list');
    this.root.setAttribute('aria-label', ariaLabel);
    this.root.tabIndex = 0;
    this.spacer = h('div', 'ui-virtual-spacer');
    this.window = h('div', 'ui-virtual-window');
    this.root.append(this.spacer, this.window);
    this.onScroll = () => this.render();
    this.root.addEventListener('scroll', this.onScroll, { passive: true });
    this._lastTranslateY = null;
    this._renderedAnchorRow = null;
    this._renderedAtBottom = false;
    this.setItems(items);
    // The viewport can grow (e.g. after rotation) without a scroll event.
    this.resizeObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(() => {
      if (!this.resizeObserver || !this.root.isConnected || this.syncRowHeight()) return;
      if (this.root.clientHeight !== this._renderedHeight) {
        this._syncScrollForResize(this._renderedHeight, this.root.clientHeight);
        this.render();
      }
    }) : null;
    this.resizeObserver?.observe(this.root);
  }

  // REG-INDEX-RESIZE (tests/ui/index-table.browser.mjs): 1440 → 412px
  // makes a 24px row 44px tall even when the viewport height stays fixed.
  // Reuse the current source and keep the top row, also for capped lists.
  syncRowHeight() {
    const next = this.measureRowHeight?.();
    if (next == null || !Number.isFinite(next) || next < 20 || next === this.rowHeight) return false;
    const anchor = this._renderedAnchorRow ?? this.root.scrollTop / this.rowHeight;
    const index = Math.floor(anchor);
    this.rowHeight = next;
    this.setItems(this.items, { index, offset: (index - anchor) * next });
    return true;
  }

  _syncScrollForResize(prevHeight, nextHeight) {
    if (!(prevHeight > 0) || !(nextHeight > 0) || prevHeight === nextHeight) return;
    const length = sourceLength(this.items);
    const totalHeight = length * this.rowHeight;
    if (Number.isFinite(totalHeight) && totalHeight <= MAX_SPACER_HEIGHT) return;
    const prev = cappedMetrics(length, this.rowHeight, prevHeight);
    const next = cappedMetrics(length, this.rowHeight, nextHeight);
    let anchorRow = this._renderedAnchorRow;
    if (!Number.isFinite(anchorRow)) {
      const rawScrollTop = Number(this.root.scrollTop);
      const prevScrollTop = Number.isFinite(rawScrollTop) ? Math.max(0, Math.min(prev.maxScroll, rawScrollTop)) : 0;
      const prevRatio = prev.maxScroll > 0 ? prevScrollTop / prev.maxScroll : 0;
      anchorRow = prevRatio * prev.maxVirtualRow;
    }
    const clampedRow = this._renderedAtBottom
      ? next.maxVirtualRow
      : Math.min(next.maxVirtualRow, Math.max(0, anchorRow));
    this.root.scrollTop = next.maxVirtualRow > 0 ? (clampedRow / next.maxVirtualRow) * next.maxScroll : 0;
  }

  /** `at` puts one row at an offset in the view instead of starting at the
   * top, so the rows are built once.
   * @param {any} items @param {{ index: number, offset: number } | null} [at] */
  setItems(items, at = null) {
    this.items = Array.isArray(items) || validLazySource(items) ? items : [];
    const totalHeight = sourceLength(this.items) * this.rowHeight;
    const spacerHeight = Number.isFinite(totalHeight) ? Math.min(totalHeight, MAX_SPACER_HEIGHT) : MAX_SPACER_HEIGHT;
    this.totalHeight = totalHeight;
    this.spacerHeight = spacerHeight;
    this.spacer.style.height = spacerHeight + 'px'; // runtime geometry
    // +2px for the list border: a short list is exactly as tall as its rows.
    this.root.style.setProperty('--ui-virtual-content', (spacerHeight + 2) + 'px');
    this.first = undefined;
    this.last = undefined;
    this._lastTranslateY = null;
    this._renderedAnchorRow = null;
    this._renderedAtBottom = false;
    if (at && at.index >= 0 && at.index < sourceLength(this.items)) this.placeRow(at.index, at.offset);
    else this.render(true);
  }

  render(reset = false) {
    const active = document.activeElement;
    const inWindow = Boolean(active && typeof this.window.contains === 'function' && this.window.contains(active));
    const activeRow = inWindow
      ? (active.closest?.('[data-virtual-index]') || (active.dataset?.virtualIndex != null ? active : null))
      : null;
    const focusedIndex = activeRow ? Number(activeRow.dataset.virtualIndex) : null;
    const focusableSel = 'button, [href], input, select, textarea, [tabindex]';
    const focusedSubIndex = activeRow && active !== activeRow && active !== activeRow.firstElementChild && typeof activeRow.querySelectorAll === 'function'
      ? [...activeRow.querySelectorAll(focusableSel)].indexOf(active)
      : -1;
    if (reset) this.root.scrollTop = 0;
    this._renderedHeight = this.root.clientHeight;
    const height = this._renderedHeight || 480;
    const length = sourceLength(this.items);
    const overscan = Number.isFinite(Number(this.overscan)) ? Math.max(0, Math.min(100, Math.floor(Number(this.overscan)))) : 0;
    const totalHeight = length * this.rowHeight;
    const spacerHeight = Number.isFinite(totalHeight) ? Math.min(totalHeight, MAX_SPACER_HEIGHT) : MAX_SPACER_HEIGHT;
    const maxScroll = Math.max(0, spacerHeight - height);
    const rawScrollTop = Number(this.root.scrollTop);
    const scrollTop = Number.isFinite(rawScrollTop) ? Math.max(0, Math.min(maxScroll, rawScrollTop)) : 0;
    this.renderedTop = scrollTop; // reading it back after the rows changed would force a layout
    let first;
    let translateY;
    let offsetInRow = 0;
    if (!Number.isFinite(totalHeight) || totalHeight > MAX_SPACER_HEIGHT) {
      const { maxVirtualRow } = cappedMetrics(length, this.rowHeight, height, spacerHeight);
      const ratio = maxScroll > 0 ? scrollTop / maxScroll : 0;
      const virtualRow = ratio * maxVirtualRow;
      this._renderedAnchorRow = virtualRow;
      this._renderedAtBottom = maxScroll > 0 && scrollTop >= maxScroll;
      const rawFirst = length > 0 ? Math.min(length - 1, Math.max(0, Math.floor(virtualRow))) : 0;
      offsetInRow = (virtualRow - rawFirst) * this.rowHeight;
      first = Math.max(0, rawFirst - overscan);
      translateY = Math.round(scrollTop - ((rawFirst - first) * this.rowHeight + offsetInRow));
    } else {
      this._renderedAnchorRow = null;
      this._renderedAtBottom = false;
      const rawFirst = Math.floor(scrollTop / this.rowHeight);
      offsetInRow = scrollTop - rawFirst * this.rowHeight;
      first = Math.max(0, rawFirst - overscan);
      translateY = first * this.rowHeight;
    }
    const count = Math.max(1, Math.ceil((height + offsetInRow) / this.rowHeight) + overscan * 2);
    const last = Math.min(length, first + count);
    // REG-INDEX-PAINT-WINDOW (tests/audit-track-9.test.mjs): mounting
    // .cxx_destruct already painted 32 rows. The first resize to 670px
    // needs 28, so avoid a second layout just to grow the trailing buffer.
    // Only the unscrolled top has no leading buffer to replenish.
    if (scrollTop === 0 && this.first === 0 && this._lastTranslateY === 0 &&
        this.last < last && this.last >= Math.ceil(height / this.rowHeight) + Math.ceil(overscan / 2)) return;
    if (first === this.first && last === this.last) {
      if (translateY !== this._lastTranslateY) {
        this._lastTranslateY = translateY;
        this.window.style.transform = `translateY(${translateY}px)`; // virtualization geometry
      }
      return;
    }
    // REG-UI-LIST-SCROLL (tests/ui/design-refresh.browser.mjs): a one-row
    // scroll rebuilt the entire window and moved keyboard focus. Keep only
    // the overlap of two windows on the same source. setItems invalidates it.
    const start = Math.max(first, this.first ?? last);
    const end = Math.min(last, this.last ?? first);
    const overlap = start < end && this.window.childElementCount === this.last - this.first;
    if (overlap) {
      for (let i = this.first; i < start; i++) this.window.firstElementChild.remove();
      for (let i = this.last; i > end; i--) this.window.lastElementChild.remove();
      if (first < start) this.window.prepend(this._rows(first, start));
      if (last > end) this.window.append(this._rows(end, last));
    } else {
      this.window.replaceChildren(this._rows(first, last));
    }
    this.first = first;
    this.last = last;
    this._lastTranslateY = translateY;
    this.window.style.transform = `translateY(${translateY}px)`; // virtualization geometry

    if (Number.isInteger(focusedIndex) && document.activeElement !== active) {
      const replacement = this.window.querySelector?.(`[data-virtual-index="${focusedIndex}"]`);
      if (replacement) {
        let target = null;
        if (focusedSubIndex >= 0 && typeof replacement.querySelectorAll === 'function') {
          const sub = replacement.querySelectorAll(focusableSel)[focusedSubIndex];
          if (sub && typeof sub.focus === 'function') target = sub;
        }
        if (!target) {
          const inner = replacement.firstElementChild;
          if (inner && typeof inner.focus === 'function') target = inner;
          else if (typeof replacement.focus === 'function') target = replacement;
        }
        if (target) target.focus({ preventScroll: true });
      } else {
        // Never allow virtualization alone to dump keyboard/VoiceOver focus on
        // document.body. Preserve the logical list as the focus owner.
        this.root.dataset.activeVirtualIndex = String(focusedIndex);
        this.root.focus({ preventScroll: true });
      }
    }
  }

  _rows(first, last) {
    const frag = document.createDocumentFragment();
    for (let index = first; index < last; index++) {
      const row = this.renderRow(sourceItem(this.items, index), index);
      // REG-INDEX-STRIPES (tests/ui/index-table.browser.mjs): DOM positions
      // shift during scrolling. Use the one-based row number for striping.
      const item = h('div', index % 2 ? 'ui-virtual-row is-even' : 'ui-virtual-row');
      item.setAttribute('role', 'listitem');
      item.dataset.virtualIndex = String(index);
      item.id = this.rowIdPrefix + index;
      item.style.height = this.rowHeight + 'px'; // virtualization geometry
      if (row.style) row.style.height = '100%';
      item.append(row);
      frag.append(item);
    }
    return frag;
  }

  /** Bring a row into view; 'auto' leaves the list alone when the row is already visible. */
  scrollToIndex(index, { align = 'auto' } = {}) {
    const length = sourceLength(this.items);
    if (!Number.isInteger(index) || index < 0 || index >= length) return;
    const height = this.root.clientHeight || this._renderedHeight || 480;
    const total = length * this.rowHeight;
    let top;
    let scrollTop = Number(this.root.scrollTop) || 0;
    if (Number.isFinite(total) && total <= MAX_SPACER_HEIGHT) {
      const rowTop = index * this.rowHeight;
      const above = rowTop < scrollTop;
      const below = rowTop + this.rowHeight > scrollTop + height;
      if (!above && !below) return;
      top = align === 'nearest' ? (above ? rowTop : rowTop + this.rowHeight - height) : rowTop - (height - this.rowHeight) / 2;
    } else {
      const { maxScroll, maxVirtualRow } = cappedMetrics(length, this.rowHeight, height);
      const first = maxScroll > 0 ? (scrollTop / maxScroll) * maxVirtualRow : 0;
      const visible = height / this.rowHeight;
      if (index >= first && index + 1 <= first + visible) return;
      const wanted = align === 'nearest' ? (index < first ? index : index + 1 - visible) : index - (visible - 1) / 2;
      top = maxVirtualRow > 0 ? (Math.max(0, Math.min(maxVirtualRow, wanted)) / maxVirtualRow) * maxScroll : 0;
    }
    this.root.scrollTop = Math.max(0, top);
    this.render();
  }

  /** Scroll so that row `index` starts `offset` px below the top of the view. */
  placeRow(index, offset = 0) {
    const length = sourceLength(this.items);
    if (!Number.isInteger(index) || index < 0 || index >= length) return;
    const total = length * this.rowHeight;
    let top = index * this.rowHeight - offset;
    if (!(Number.isFinite(total) && total <= MAX_SPACER_HEIGHT)) {
      const { maxScroll, maxVirtualRow } = cappedMetrics(length, this.rowHeight, this.root.clientHeight || this._renderedHeight || 480);
      top = maxVirtualRow > 0 ? (Math.max(0, Math.min(maxVirtualRow, top / this.rowHeight)) / maxVirtualRow) * maxScroll : 0;
    }
    this.root.scrollTop = Math.max(0, top);
    this.render();
  }

  getState() { return { scrollTop: this.root.scrollTop, activeIndex: this.root.dataset.activeVirtualIndex || null }; }
  restoreState(state) {
    if (!state) return;
    this.root.scrollTop = Number(state.scrollTop) || 0;
    if (state.activeIndex != null) this.root.dataset.activeVirtualIndex = String(state.activeIndex);
    this.render();
  }
  dispose() {
    this.root.removeEventListener('scroll', this.onScroll);
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
  }
}

/* Strings list: some scanned "strings" are really binary data that happen to
   decode (for example a table of 16-bit numbers read as UTF-16 gives U+FFFF
   noncharacters between private-use code points). They used
   to show as blank boxes. Show invisible and non-text code points as \u{…}
   escapes so the row is readable, and flag rows that are mostly such code
   points. Display only: the scanned data, search and navigation are unchanged. */
const NON_TEXT_CODE_POINT = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\uE000-\uF8FF\uFDD0-\uFDEF\uFFFE\uFFFF\uFFFD]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/gu;
export function visibleStringText(value) {
  const raw = typeof value === 'string' ? value : String(value ?? '');
  let bad = 0;
  const out = raw
    .replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t')
    .replace(NON_TEXT_CODE_POINT, (ch) => { bad++; return `\\u{${ch.codePointAt(0).toString(16).toUpperCase()}}`; });
  const total = [...raw].length || 1;
  return { text: out, suspicious: bad > 0 && bad * 2 >= total };
}

/* Long press for touch and pen. iPad Safari never sends `contextmenu` for a
   long press, so menus that only listened for it (pseudo-C variables,
   globals and functions) could not be reached on an iPad. Calls
   onLongPress({ target, clientX, clientY, preventDefault }) after `ms`
   without moving, then swallows the click that the release would cause.
   Mouse input is left to the normal right-click `contextmenu`. Returns a
   function that removes the listeners. */
export function attachTouchLongPress(el, onLongPress, { ms = 500, slop = 10 } = {}) {
  if (!el || typeof el.addEventListener !== 'function' || typeof onLongPress !== 'function') return () => {};
  let timer = 0;
  let start = null;
  let firedAt = 0;
  let releaseGuard = null;
  let releasePointerId = null;
  const clearReleaseGuard = () => releaseGuard?.();
  const cancel = () => { if (timer) clearTimeout(timer); timer = 0; start = null; };
  const onDown = (event) => {
    if (event.isPrimary === false) return;
    clearReleaseGuard();
    if (event.pointerType === 'mouse') return;
    cancel();
    start = { x: event.clientX, y: event.clientY, target: event.target, pointerId: event.pointerId };
    timer = setTimeout(() => { // clock-ok: long-press gesture timer (UI input only)
      timer = 0;
      if (!start) return;
      firedAt = Date.now(); // clock-ok: long-press gesture window (UI input only)
      const fired = start;
      start = null;
      // The release's click lands on whatever is under the finger after the
      // menu opened (its backdrop), so swallow it at the document level.
      const doc = el.ownerDocument ?? globalThis.document;
      if (doc) {
        // REG-ORDINARY-LONG-PRESS-CANCEL (ordinary-gesture-lifetime.test.mjs):
        // a cancelled touch cannot produce a release click, and a new press
        // must not inherit an unconsumed click guard from the old gesture.
        const clear = () => {
          clearTimeout(expiry);
          doc.removeEventListener('click', swallow, { capture: true });
          doc.removeEventListener('pointerdown', nextPress, { capture: true });
          doc.removeEventListener('pointercancel', cancelRelease, { capture: true });
          if (releaseGuard === clear) { releaseGuard = null; releasePointerId = null; }
        };
        const swallow = (event) => {
          clear();
          event.preventDefault();
          event.stopPropagation();
        };
        const cancelRelease = (event) => {
          if (event.pointerId === fired.pointerId) clear();
        };
        const nextPress = (event) => { if (event.isPrimary !== false) clear(); };
        releaseGuard = clear;
        releasePointerId = fired.pointerId;
        const expiry = setTimeout(clear, 800); // clock-ok: bounds the release-click guard (UI input only)
        doc.addEventListener('click', swallow, { capture: true });
        doc.addEventListener('pointerdown', nextPress, { capture: true });
        doc.addEventListener('pointercancel', cancelRelease, { capture: true });
      }
      onLongPress({ target: fired.target, clientX: fired.x, clientY: fired.y, preventDefault() {}, touchLongPress: true });
    }, ms);
  };
  const onMove = (event) => {
    if (!start) return;
    if (Math.abs(event.clientX - start.x) > slop || Math.abs(event.clientY - start.y) > slop) cancel();
  };
  const onCancel = (event) => {
    cancel();
    if (event.pointerId === releasePointerId) clearReleaseGuard();
  };
  // Android Chrome sends its own contextmenu for a long press. If it comes
  // first, let it open the menu and drop our timer; if ours already fired,
  // swallow the native one so the menu does not open twice. A contextmenu
  // that the long-press handler dispatches itself (marked touchLongPress)
  // passes through.
  const onContextMenu = (event) => {
    if (event.touchLongPress) return;
    if (start) { cancel(); return; }
    if (firedAt && Date.now() - firedAt < 1000) { // clock-ok: long-press gesture window (UI input only)
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  };
  el.addEventListener('pointerdown', onDown, { passive: true });
  el.addEventListener('pointermove', onMove, { passive: true });
  el.addEventListener('pointerup', cancel, { passive: true });
  el.addEventListener('pointercancel', onCancel, { passive: true });
  el.addEventListener('contextmenu', onContextMenu, true);
  return () => {
    cancel();
    clearReleaseGuard();
    el.removeEventListener('pointerdown', onDown);
    el.removeEventListener('pointermove', onMove);
    el.removeEventListener('pointerup', cancel);
    el.removeEventListener('pointercancel', onCancel);
    el.removeEventListener('contextmenu', onContextMenu, true);
  };
}
