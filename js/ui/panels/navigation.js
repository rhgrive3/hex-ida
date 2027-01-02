import { capturePanelBinary } from './binary-snapshot.js';
import { isStringCandidate } from '../../binary/region-lookup.js';
import { prettyName, readableName, isMangled } from '../../rtti.js';
import { recordFallback } from '../../core/wasm-telemetry.js';
import { Sheet, el, button, list, groupRow, tapRow, toast, alertDialog, userError } from "../../ui.js";
import { addrHex, addrText, parseAddress, parseAddressExpr, parseHexPattern } from "../../format.js";
import { numericResultOwner } from './search.js';
import { numberQuery } from "../numeric-pattern.js";
import { t, pick } from "../../i18n.js";
import { queryStrings, queryFunctionsFast } from "../explorer-index.js";

export function showJump(app) {
  const region = app.store.get("currentRegion");
  if (!region) return;
  let focusTimer = null;
  let lookup = null;
  const { isCurrentBinary } = capturePanelBinary(app);
  const sheet = new Sheet(t("jump.title"), {
    onClose: () => {
      lookup?.abort();
      if (focusTimer != null) { clearTimeout(focusTimer); focusTimer = null; }
    },
  });

  const field = el("div", "field");
  const input = el("input");
  input.type = "text";
  input.inputMode = "text";
  input.autocapitalize = "off";
  input.autocomplete = "off";
  input.spellcheck = false;
  input.placeholder = "0x" + addrText(region.vmAddr);
  field.append(input, button(t("btn.go"), 'chip strong', go));
  sheet.body.append(field);

  sheet.body.append(el("div", "hint", t("jump.hint", {
    from: addrHex(region.vmAddr),
    to: addrHex(region.vmAddr + region.size),
  })));

  const quick = list();
  quick.append(groupRow(t("jump.group")));
  quick.append(tapRow(t("jump.sectionStart"), {
    right: addrHex(region.vmAddr),
    onTap: () => { sheet.close(); app.goToAddress(region.vmAddr); },
  }));
  quick.append(tapRow(t("jump.sectionEnd"), {
    right: addrHex(region.vmAddr + region.size),
    onTap: () => {
      sheet.close();
      if (!app.viewer.totalRows) return;
      const lastRow = typeof app.viewer.totalRowsBig === "bigint" && app.viewer.totalRowsBig > 0n
        ? app.viewer.totalRowsBig - 1n
        : app.viewer.totalRows - 1;
      app.viewer.goToRow(lastRow, "top");
    },
  }));
  const slice = app.currentSlice();
  if (slice && slice.info && slice.info.entry != null) {
    quick.append(tapRow(t("jump.entry"), {
      right: addrHex(slice.info.entry),
      onTap: () => { sheet.close(); app.goToAddress(slice.info.entry, { announce: true }); },
    }));
  }
  sheet.body.append(quick);

  const savedBookmarks = (app.bookmarks?.list?.() || []).slice(0, 8);
  if (savedBookmarks.length) {
    const bmList = list();
    bmList.append(groupRow(pick("★ ブックマーク", "★ Bookmarks")));
    for (const bm of savedBookmarks) {
      let bmAddr = null;
      try { bmAddr = BigInt(bm.addr); } catch { continue; }
      const hex = addrHex(bmAddr);
      bmList.append(tapRow(bm.name || hex, {
        sub: bm.note ? String(bm.note) : "",
        right: hex,
        onTap: () => {
          sheet.close();
          if (!app.goToAddress(bmAddr, { announce: true })) return;
          const row = app.viewer?.rowOfAddress?.(bmAddr);
          if (row != null) { app.viewer.select(row, false); app.store.set({ selectedRow: row }); }
        },
      }));
    }
    if (bmList.children.length > 1) sheet.body.append(bmList);
  }

  input.addEventListener("keydown", (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter") go();
  });
  focusTimer = setTimeout(() => { focusTimer = null; if (sheet.root.isConnected) input.focus(); }, 50);

  function resolveExactSymbolOrBookmark(raw) {
    const q = String(raw || "").trim().toLowerCase();
    if (!q) return null;
    const bookmarks = app.bookmarks?.list?.() || [];
    for (const bm of bookmarks) {
      const name = String(bm?.name || "").toLowerCase();
      if (name && name === q && bm?.addr != null) {
        try { return BigInt(bm.addr); } catch { recordFallback('navigation:catch_L94'); }
      }
    }
    const sym = app.symbols;
    const renames = sym?.renames instanceof Map ? sym.renames : null;
    if (renames) {
      for (const [addrKey, name] of renames) {
        if (String(name || "").toLowerCase() === q) {
          try { return BigInt(addrKey); } catch { recordFallback('navigation:catch_L102'); }
        }
      }
    }
    const names = sym && Array.isArray(sym.names) ? sym.names : [];
    for (let i = 0; i < names.length; i++) {
      if (String(names[i] || "").toLowerCase() === q && sym.addrs?.[i] != null) return sym.addrs[i];
    }
    return null;
  }

  function resolveSymbolOrBookmark(raw) {
    const q = String(raw || "").trim().toLowerCase();
    if (!q) return null;
    const bookmarks = app.bookmarks?.list?.() || [];
    for (const bm of bookmarks) {
      const name = String(bm?.name || "").toLowerCase();
      if (name && name === q && bm?.addr != null) {
        try { return BigInt(bm.addr); } catch { recordFallback('navigation:catch_L120'); }
      }
    }
    const sym = app.symbols;
    const renames = sym?.renames instanceof Map ? sym.renames : null;
    if (renames) {
      for (const [addrKey, name] of renames) {
        if (String(name || "").toLowerCase() === q) {
          try { return BigInt(addrKey); } catch { recordFallback('navigation:catch_L128'); }
        }
      }
    }
    const names = sym && Array.isArray(sym.names) ? sym.names : [];
    for (let i = 0; i < names.length; i++) {
      if (String(names[i] || "").toLowerCase() === q && sym.addrs?.[i] != null) return sym.addrs[i];
    }
    const sub = /^sub_?([0-9a-f]+)$/i.exec(q);
    if (sub) { try { return BigInt("0x" + sub[1]); } catch { recordFallback('navigation:catch_L137'); } }
    for (const bm of bookmarks) {
      const hay = [bm?.name, bm?.note, bm?.tag, ...(Array.isArray(bm?.tags) ? bm.tags : [])].filter(Boolean).join(" ").toLowerCase();
      if (hay.includes(q) && bm?.addr != null) {
        try { return BigInt(bm.addr); } catch { recordFallback('navigation:catch_L141'); }
      }
    }
    if (renames) {
      for (const [addrKey, name] of renames) {
        if (String(name || "").toLowerCase().includes(q)) {
          try { return BigInt(addrKey); } catch { recordFallback('navigation:catch_L147'); }
        }
      }
    }
    for (let i = 0; i < names.length; i++) {
      if (String(names[i] || "").toLowerCase().includes(q) && sym.addrs?.[i] != null) return sym.addrs[i];
    }
    return null;
  }

  function resolveJumpTarget(raw) {
    const exact = resolveExactSymbolOrBookmark(raw);
    if (exact != null) return exact;
    const expr = parseAddressExpr(raw, resolveExactSymbolOrBookmark);
    if (expr != null && expr >= 0n) return expr;
    return resolveSymbolOrBookmark(raw);
  }

  input.addEventListener('input', () => lookup?.abort());
  async function go() {
    lookup?.abort();
    const query = input.value.trim();
    let v = resolveJumpTarget(query);
    if (v == null && query && app.symbols?.funcs?.length) {
      const controller = lookup = new AbortController();
      try {
        const result = await queryFunctionsFast(app, query, {signal:controller.signal});
        if (controller.signal.aborted || !isCurrentBinary() || input.value.trim() !== query) return;
        // REG-DEMANGLED-JUMP: an omitted overload makes an apparent
        // unique match unsafe. Compare aliases only on a complete page.
        if (result.complete && result.total === result.items.length) {
          const wanted = query.toLowerCase();
          const hits = new Set();
          for (const {name, addr, inferred} of result.items) {
            if (inferred || !isMangled(name) && !/^_?_R/.test(name)) continue;
            if (prettyName(name).toLowerCase() === wanted || readableName(name).toLowerCase() === wanted) hits.add(addr);
          }
          if (hits.size === 1) v = hits.values().next().value;
        }
      } catch {
        if (controller.signal.aborted) return;
        recordFallback('navigation:demangled-jump');
      }
    }
    if (v == null) { toast(t("jump.invalid")); return; }
    sheet.close();
    if (!app.goToAddress(v, { announce: true })) return;
    // Select the target so the address bar and the next action refer to it.
    const row = app.viewer?.rowOfAddress?.(v);
    if (row != null) { app.viewer.select(row, false); app.store.set({ selectedRow: row }); }
  }
}

export function showSearch(app) {
  const region = app.store.get("currentRegion");
  if (!region) return;
  const { isCurrentBinary } = capturePanelBinary(app);
  let runSeq = 0;
  let closed = false;
  let focusTimer = null;
  const sheet = new Sheet(t("search.title"), {
    onClose: () => {
      closed = true;
      runSeq++;
      if (focusTimer != null) { clearTimeout(focusTimer); focusTimer = null; }
      if (running) { app.backend.cancelSearch(running); running = false; }
      app.backend.onSearchProgress = null;
    },
  });

  const rawKind = app.store.get("searchKind") || "asm";
  let kind = ["asm", "text", "hex", "num", "addr"].includes(rawKind) ? rawKind : "asm";

  const chips = el("div", "chips");
  const defs = [
    ["asm", t("search.kind.asm")],
    ["text", t("search.kind.text")],
    ["hex", t("search.kind.hex")],
    ["num", t("search.kind.num")],
    ["addr", t("search.kind.addr")],
  ];
  const chipEls = new Map();
  for (const [k, label] of defs) {
    const c = button(label, "chip", () => setKind(k));
    c.setAttribute("aria-pressed", String(k === kind));
    chipEls.set(k, c);
    chips.append(c);
  }

  const field = el("div", "field");
  const input = el("input");
  input.type = "search";
  input.autocapitalize = "off";
  input.autocomplete = "off";
  input.spellcheck = false;
  input.value = app.store.get("searchQuery") || "";
  const goBtn = button(t("btn.find"), 'chip strong', () => (running ? stop() : run()));
  field.append(input, goBtn);

  const bar = el("div", "progress");
  const fill = el("i");
  bar.append(fill);

  const status = el("div", "hint", "");
  const results = list();

  sheet.body.append(chips, field, bar, status, results);
  setKind(kind);
  focusTimer = setTimeout(() => { focusTimer = null; if (sheet.root.isConnected) input.focus(); }, 50);

  input.addEventListener("keydown", (e) => { if (e.isComposing || e.keyCode === 229) return; if (e.key === "Enter") run(); });

  let running = false;
  function clearSearchResults() {
    if (running) stop();
    results.replaceChildren();
    fill.style.width = "0%";
    status.textContent = "";
  }
  input.addEventListener("input", () => {
    clearSearchResults();
    status.textContent = t("search.help." + kind, { region: region.name });
  });

  function setKind(k) {
    const safeKind = chipEls.has(k) ? k : "asm";
    if (safeKind !== kind) clearSearchResults();
    kind = safeKind;
    app.store.set({ searchKind: safeKind });
    for (const [key, c] of chipEls) c.setAttribute("aria-pressed", String(key === safeKind));
    input.placeholder = t("search.ph." + safeKind);
    status.textContent = t("search.help." + safeKind, { region: region.name });
  }

  function run() {
    const q = input.value.trim();
    app.store.set({ searchQuery: q });
    if (!q) {
      if (kind === "num") { clearSearchResults(); status.textContent = t("search.needQuery"); }
      else toast(t("search.needQuery"));
      return;
    }

    if (kind === "addr") {
      const v = parseAddress(q);
      if (v == null) { toast(t("search.badAddr")); return; }
      sheet.close();
      app.goToAddress(v, { announce: true });
      return;
    }
    const params = { regionId: region.id, kind, from: 0 };
    if (kind === "hex") {
      const pat = parseHexPattern(q);
      if (!pat) { toast(t("search.badHex")); return; }
      params.hex = pat;
    } else if (kind === "num") {
      params.number = numberQuery(q, app.store.get("architecture"));
      if (!params.number) {
        clearSearchResults();
        status.textContent = t("search.badNum");
        return;
      }
    } else {
      params.query = q;
    }

    const seq = ++runSeq;
    if (running) app.backend.cancelSearch(running);

    results.replaceChildren();
    fill.style.width = "0%";
    status.textContent = t("search.searching");
    running = true;
    goBtn.textContent = t("btn.stop");

    const progress = (p) => {
      if (closed || seq !== runSeq || !sheet.root.isConnected || !isCurrentBinary() || !p?.all) return;
      fill.style.width = Math.min(100, Math.round((p.done / p.all) * 100)) + "%";
      status.textContent = t("search.searchingN", { n: p.hits ?? 0 });
    };

    let request;
    try {
      request = app.backend.search(params, progress);
    } catch (err) {
      running = false;
      goBtn.textContent = t("btn.find");
      status.textContent = "";
      alertDialog(t("search.failed"), userError(err));
      return;
    }
    running = request;
    Promise.resolve(request).then((res) => {
      if (closed || seq !== runSeq || !sheet.root.isConnected || !isCurrentBinary()) return;
      running = false;
      goBtn.textContent = t("btn.find");
      fill.style.width = "100%";
      if (res.cancelled) status.textContent = t("search.stopped", { n: res.results.length });
      else if (!res.results.length) status.textContent = t("search.none", { region: region.name });
      else {
        status.textContent = t("search.count", { n: res.results.length }) +
          (res.capped ? t("search.capped", { n: res.results.length }) : "");
      }
      render(res.results);
    }).catch((err) => {
      if (closed || seq !== runSeq || !sheet.root.isConnected || !isCurrentBinary()) return;
      const cancelled = err?.name === "AbortError" || err?.code === "ABORT_ERR";
      running = false;
      goBtn.textContent = t("btn.find");
      status.textContent = cancelled ? t("search.stopped", { n: 0 }) : "";
      if (!cancelled) alertDialog(t("search.failed"), userError(err));
    });
  }

  function stop() {
    runSeq++;
    if (running) app.backend.cancelSearch(running);
    running = false;
    goBtn.textContent = t("btn.find");
    status.textContent = t("search.stopped", { n: 0 });
  }

  const PAGE = 150;

  function render(items) {
    results.replaceChildren();
    let shown = 0;
    const more = tapRow(t("search.more"), { onTap: () => page() });

    const page = () => {
      more.remove();
      const frag = document.createDocumentFragment();
      const end = Math.min(items.length, shown + PAGE);
      for (; shown < end; shown++) {
        const it = items[shown];
        frag.append(tapRow(it?.addr != null ? (kind === 'num' ? addrHex : addrText)(it.addr) : "—", {
          sub: kind === 'num' ? [numericResultOwner(app, {...it, region}), it.instruction || it.text].filter(Boolean).join(' · ') : it?.text ?? "",
          onTap: () => {
            sheet.close();
            if (it.addr != null && typeof app.goToAddress === "function") {
              app.goToAddress(it.addr, { announce: true });
              const row = app.viewer?.rowOfAddress?.(it.addr) ?? it.row;
              if (row != null) {
                app.viewer?.select?.(row, false);
                app.store?.set?.({ selectedRow: row });
              }
            } else {
              app.viewer.goToRow(it.row, "third");
              app.viewer.mark(it.row);
              app.viewer.select(it.row, false);
              app.store.set({ selectedRow: it.row });
            }
          },
        }));
      }
      results.append(frag);
      if (shown < items.length) {
        more.replaceChildren();
        more.append(el("div", null, t("search.showMore", { n: Math.min(PAGE, items.length - shown) })));
        results.append(more);
      }
    };
    if (items.length) page();
  }
}

function abortFailure(signal) {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const error = new Error(reason == null ? 'Operation aborted' : String(reason));
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  return error;
}

function throwIfPanelAborted(signal) {
  if (signal?.aborted) throw abortFailure(signal);
}

async function awaitConsumer(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    Promise.resolve(promise).catch(() => {});
    throw abortFailure(signal);
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      fn(value);
    };
    const onAbort = () => finish(reject, abortFailure(signal));
    signal.addEventListener('abort', onAbort, { once:true });
    Promise.resolve(promise).then((value) => finish(resolve, value), (error) => finish(reject, error));
  });
}

/**
 * Budgeted toolbar string browser. Unlike the historical panel this reuses the
 * file-scoped StringCollection and the incremental shared string index.
 */
export function showStrings(app) {
  const info = app.store.get('fileInfo');
  if (!info) { toast(t('err.openFirst')); return; }
  const { isCurrentBinary } = capturePanelBinary(app, info);
  const controller = new AbortController();
  let queryController = null;
  const sheet = new Sheet(t('strings.title'), {
    onClose:() => {
      queryController?.abort('strings-sheet-closed');
      queryController = null;
      controller.abort('strings-sheet-closed');
    },
  });
  const regions = app.store.get('regions') || [];
  const candidates = regions.filter((r) => r.size > 0n &&
    isStringCandidate(r));
  const currentRegion = app.store.get('currentRegion');
  const targets = candidates.length ? candidates : (currentRegion && !currentRegion.stringMetadata ? [currentRegion] : []);
  let active = targets[0] || null;
  let collection = null;
  const rowsByRegion = new Map();
  let renderSerial = 0;

  const chips = el('div', 'chips');
  const field = el('div', 'field');
  const input = el('input');
  input.type = 'search';
  input.placeholder = t('strings.filter');
  input.autocapitalize = 'off';
  input.autocomplete = 'off';
  input.spellcheck = false;
  field.append(input);
  const status = el('div', 'hint', t('strings.scanning'));
  const results = list();
  sheet.body.append(chips, field, status, results);

  const renderRows = async () => {
    const serial = ++renderSerial;
    queryController?.abort('strings-query-superseded');
    queryController = null;
    if (controller.signal.aborted || !collection) return;
    if (!active) {
      status.textContent = t('strings.none');
      results.replaceChildren(tapRow(t('strings.none'), { disabled:true }));
      return;
    }
    const activeQuery = new AbortController();
    queryController = activeQuery;
    const rows = rowsByRegion.get(active.id) || [];
    try {
      const MATCH_CAP = 600;
      const rawFiltered = await queryStrings(rows, input.value, { signal:activeQuery.signal, limit:MATCH_CAP + 1 });
      if (controller.signal.aborted || activeQuery.signal.aborted || serial !== renderSerial || !sheet.root.isConnected || !isCurrentBinary()) return;
      const hasMoreMatches = rawFiltered.length > MATCH_CAP;
      const filtered = hasMoreMatches ? rawFiltered.slice(0, MATCH_CAP) : rawFiltered;
      results.replaceChildren();
      const pageSize = 120;
      let shown = 0;
      const more = tapRow(t('search.more'), { onTap:() => page() });
      const completeness = collection.complete === false || collection.truncated
        ? pick('一部', 'partial')
        : pick('完全', 'complete');
      const updateStatus = () => {
        status.textContent = pick(
          `${rows.length.toLocaleString()} 個 · ${completeness}`,
          `${rows.length.toLocaleString()} items · ${completeness}`,
        ) +
          (filtered.length > pageSize
            ? pick(
              ` · ${shown.toLocaleString()}/${filtered.length.toLocaleString()}件表示`,
              ` · showing ${shown.toLocaleString()}/${filtered.length.toLocaleString()}`,
            )
            : '') +
          (hasMoreMatches ? pick(' · 検索結果は先頭600件', ' · first 600 matches') : '');
      };
      const page = () => {
        more.remove();
        const frag = document.createDocumentFragment();
        const end = Math.min(filtered.length, shown + pageSize);
        for (; shown < end; shown++) {
          const row = filtered[shown];
          frag.append(tapRow(row.text, {
            sub:addrHex(row.addr),
            onTap:() => {
              sheet.close();
              if (app?.analysisQueries) showXrefs(app, row.addr);
              else if (typeof app.goToStringAddress === 'function') app.goToStringAddress(active, row.addr);
              else app.goToAddress(row.addr, { announce:true });
            },
          }));
        }
        results.append(frag);
        if (shown < filtered.length) {
          more.replaceChildren();
          more.append(el('div', null, t('search.showMore', {
            n:Math.min(pageSize, filtered.length - shown),
          })));
          results.append(more);
        }
        updateStatus();
      };
      if (filtered.length) page();
      else {
        results.append(tapRow(t('strings.none'), { disabled:true }));
        updateStatus();
      }
    } catch (error) {
      if (controller.signal.aborted || activeQuery.signal.aborted || error?.name === 'AbortError' || !isCurrentBinary()) return;
      status.textContent = '';
      alertDialog(t('search.failed'), userError(error));
    }
  };

  const targetIds = new Set(targets.map((r) => r.id));
  const syncChipPressed = () => {
    for (const child of chips.children) child.setAttribute('aria-pressed', String(child._region === active));
  };
  const sectionCounts = new Map();
  for (const region of targets) sectionCounts.set(region.section, (sectionCounts.get(region.section) || 0) + 1);
  const addRegionChip = (region) => {
    const label = sectionCounts.get(region.section) > 1
      ? (region.name && region.name !== region.section ? region.name : `${region.section} · ${addrHex(region.vmAddr)}`)
      : region.section || region.name;
    const chip = button(label, 'chip mono', () => {
      active = region;
      syncChipPressed();
      void renderRows();
    });
    chip._region = region;
    chip.setAttribute('aria-pressed', String(region === active));
    chips.append(chip);
  };
  for (const region of targets) addRegionChip(region);
  input.addEventListener('input', (e) => { if (e?.isComposing) return; void renderRows(); });
  input.addEventListener('compositionend', () => { void renderRows(); });

  void (async () => {
    try {
      collection = await awaitConsumer(app.ensureStrings?.(), controller.signal);
      throwIfPanelAborted(controller.signal);
      if (!sheet.root.isConnected || !isCurrentBinary()) return;
      if (!Array.isArray(collection)) {
        status.textContent = t('strings.none');
        results.replaceChildren(tapRow(t('strings.none'), { disabled:true }));
        return;
      }
      for (const row of collection) {
        const id = row?.region?.id;
        if (id == null) continue;
        if (!targetIds.has(id) && row.region) {
          targetIds.add(id);
          targets.push(row.region);
          addRegionChip(row.region);
        }
        const bucket = rowsByRegion.get(id) || [];
        bucket.push(row);
        rowsByRegion.set(id, bucket);
      }
      if (!active || !(rowsByRegion.get(active.id)?.length)) {
        const firstWithRows = targets.find((r) => (rowsByRegion.get(r.id)?.length || 0) > 0);
        if (firstWithRows) {
          active = firstWithRows;
          syncChipPressed();
        }
      }
      await renderRows();
    } catch (error) {
      if (controller.signal.aborted || error?.name === 'AbortError' || !isCurrentBinary()) return;
      status.textContent = '';
      alertDialog(t('search.failed'), userError(error));
    }
  })();
}

/* The xref sheet used to print internal words ("complete", "reference",
   "call") inside a Japanese sentence. Translate the common ones and keep any
   unknown value as is, so nothing is hidden. */
const XREF_STATE_TEXT = Object.freeze({
  complete: ['すべて確認済み', 'complete'],
  partial: ['一部のみ確認', 'partial'],
  truncated: ['途中まで確認', 'truncated'],
  unknown: ['未確定', 'unknown'],
});
// REG-DATA-XREF-TEXT: the instruction names this object, not the text itself.
const XREF_VIA = {
  'string-object': ['文字列オブジェクト経由', 'through a string object'],
  selector: ['セレクタ経由', 'through a selector'],
  class: ['クラス参照経由', 'through a class reference'],
  protocol: ['プロトコル参照経由', 'through a protocol reference'],
};
const XREF_KIND_TEXT = Object.freeze({
  call: ['呼び出し', 'call'],
  direct: ['呼び出し', 'call'],
  tail: ['末尾呼び出し', 'tail call'],
  jump: ['分岐', 'jump'],
  branch: ['分岐', 'branch'],
  reference: ['アドレス参照', 'reference'],
  ref: ['アドレス参照', 'reference'],
  read: ['読み取り', 'read'],
  write: ['書き込み', 'write'],
  data: ['データ参照', 'data'],
  'data-pointer': ['データ内のポインタ', 'data pointer'],
  'objc-method': ['Objective-C メソッド表（実装アドレス）', 'Objective-C method table (implementation entry)'],
  'address-taken': ['アドレス取得', 'address taken'],
  'indirect-resolved': ['間接呼び出し（解決済み）', 'indirect call (resolved)'],
});
function xrefStateLabel(state) {
  const entry = Object.hasOwn(XREF_STATE_TEXT, String(state)) ? XREF_STATE_TEXT[String(state)] : null;
  return entry ? pick(entry[0], entry[1]) : String(state);
}
function xrefKindLabel(kind) {
  const entry = Object.hasOwn(XREF_KIND_TEXT, String(kind)) ? XREF_KIND_TEXT[String(kind)] : null;
  return entry ? pick(entry[0], entry[1]) : String(kind);
}

/** Canonical xref sheet: consume AnalysisQueryAPI pagination without weakening source completeness. */
export function showXrefs(app, target) {
  const api = app?.analysisQueries;
  if (!api) return;
  const { isCurrentBinary } = capturePanelBinary(app);
  const controller = new AbortController();
  let autoRefreshCleanup = null;
  controller.signal.addEventListener('abort', () => {
    if (typeof autoRefreshCleanup === 'function') { autoRefreshCleanup(); autoRefreshCleanup = null; }
  }, { once: true });
  // Name what the list is for: "参照元: my_puts", not a bare address.
  let targetName = '';
  try { targetName = app.symbols?.label?.(BigInt(target)) || app.symbols?.nameAt?.(BigInt(target)) || ''; } catch { targetName = ''; }
  const sheet = new Sheet(`${t('xref.title')}: ${prettyName(targetName) || addrHex(target)}`, { size: 'inspector', onClose:() => controller.abort('xrefs-sheet-closed') });
  const status = el('div', 'hint', t('xref.scanning'));
  const results = list();
  const pageSize = 400;
  let snapshot = null;
  let nextOffset = 0;
  let loaded = 0;
  let completeness = null;
  let exactTotal = null;
  let totalTrusted = true;
  let loading = false;
  let staleAttempts = 0;
  const maxStaleAttempts = 3;
  const isStaleError = (error) => (
    error?.name === 'AnalysisSnapshotStaleError'
    || error?.code === 'analysis-snapshot-stale'
    || error?.code === 'ANALYSIS_SNAPSHOT_STALE'
  );
  const more = tapRow(t('search.more'), { onTap:() => { void loadNext(); } });
  const retryBtn = button(
    pick('もう一度', 'Retry'),
    'chip',
    () => { void restartFromLatest(); },
  );
  retryBtn.hidden = true;
  const openTargetBtn = button(
    pick('この場所を開く', 'Open this location'),
    'chip',
    () => {
      sheet.close();
      try { app.goToAddress?.(BigInt(target), { announce:true, preferPseudocode:false }); } catch { recordFallback('navigation:catch_L618'); }
    },
  );
  openTargetBtn.classList?.add?.('xref-open');
  sheet.body.append(el('div', 'hint', `${addrHex(target)}\n${t('xref.hint')}`), openTargetBtn, status, retryBtn, results);

  const isIndexingInProgress = () => Boolean(
    app?.programBusy
    || app?.functionsBusy
    || app?.store?.get?.('symbolsReady') === false
    || (app?.store?.get?.('programReady') === false)
  );
  const updateStatus = () => {
    const state = completeness || 'unknown';
    if (!loaded && nextOffset == null) {
      if (state === 'complete') {
        status.textContent = t('xref.none');
      } else if (isIndexingInProgress()) {
        status.textContent = pick(
          `索引を作成中です（${xrefStateLabel(state)}）。完了後に自動で更新します。`,
          `Building analysis index (analysis state: ${state}); results will refresh automatically…`,
        );
      } else {
        status.textContent = pick(
          `この時点では参照を確認できません（${xrefStateLabel(state)}）。`,
          `No references confirmed yet (analysis state: ${state}).`,
        );
      }
      return;
    }
    const count = exactTotal != null && exactTotal >= loaded
      ? pick(
        `${loaded.toLocaleString()}/${exactTotal.toLocaleString()} 件表示`,
        `showing ${loaded.toLocaleString()}/${exactTotal.toLocaleString()}`,
      )
      : pick(
        `${loaded.toLocaleString()} 件表示`,
        `showing ${loaded.toLocaleString()}`,
      );
    status.textContent = `${count} · ${xrefStateLabel(state)}`;
  };

  const appendRows = (rows) => {
    const frag = document.createDocumentFragment();
    for (const row of rows) {
      const siteRaw = row?.site ?? row?.addr ?? row?.address;
      let site;
      try { site = BigInt(siteRaw); } catch { continue; }
      // functionAt answers only for functions with a proven end; the
      // containing start is enough to name the caller ("main+0x10"), and
      // without it most rows were bare addresses.
      // REG-MACHO-DATA-XREF (tests/ui/issue-bainary-L3-show-xrefs.test.mjs):
      // a table slot at 0x102304698 has no containing caller.
      const method = row.kind === 'objc-method';
      const pointer = row.kind === 'data-pointer' || method;
      let callerStart = pointer ? null : app.symbols?.functionAt?.(site)?.start ?? null;
      if (!pointer && callerStart == null) {
        try { callerStart = app.symbols?.functionStartAt?.(site) ?? null; } catch { callerStart = null; }
      }
      if (!pointer && callerStart == null && row?.caller != null) {
        try { callerStart = BigInt(row.caller); } catch { callerStart = null; }
      }
      // Name the place as "function+offset" so a beginner can see where in
      // the function the reference sits without opening it first.
      // An unnamed caller is "sub_…" here as in every other list
      // (REG-XREF-UNNAMED-CALLER): "0x10000761C" above "0x100007728" did not
      // say which of the two was the function.
      const ownerName = callerStart != null
        ? (app.symbols?.nameAt?.(callerStart) || `sub_${callerStart.toString(16).toUpperCase()}`)
        : addrHex(site);
      const owner = callerStart != null && site > callerStart
        ? `${ownerName}+0x${(site - callerStart).toString(16).toUpperCase()}`
        : ownerName;
      frag.append(tapRow(prettyName(method && row.name ? row.name : owner), {
        mono:true,
        sub:pointer && !method ? xrefKindLabel(row.kind) : `${addrHex(site)} · ${xrefKindLabel(row.kind || row.refKind || 'reference')}${XREF_VIA[row.via] ? ` · ${pick(...XREF_VIA[row.via])}` : ''}`,
        onTap:() => {
          sheet.close();
          const router = typeof window !== 'undefined' ? window.__hexUi?.router : null;
          // REG-XREF-BACK: goToAddress picks the screen itself. Opening the
          // listing first left an extra stop, so Back from the caller went to
          // a listing the reader had never seen.
          const routeBefore = router?.current;
          // #10214 (ui-xref-string-navigation, issue-bainary-L3-show-xrefs):
          // only code references have a caller to open in pseudocode.
          const navigated = app.goToAddress(site, pointer
            ? { announce:true, preferPseudocode:false }
            : { announce:true, preferPseudocode:true, functionStart:callerStart });
          if (router && router.current === routeBefore && routeBefore?.route?.id !== 'code' && typeof router.navigate === 'function') {
            router.navigate('/code/' + site.toString());
          }
          if (navigated !== false) {
            const row = app.viewer?.rowOfAddress?.(site);
            if (row != null) {
              app.viewer?.mark?.(row);
              app.viewer?.select?.(row, false);
              app.store?.set?.({ selectedRow: row, currentAddress: site });
            } else {
              app.store?.set?.({ currentAddress: site });
            }
            const addrEl = app.dom?.addrCur || (typeof document !== 'undefined' ? document.getElementById('addr-cur') : null);
            if (addrEl) addrEl.textContent = addrHex(site);
          }
        },
      }));
    }
    results.append(frag);
  };

  const markPaginationPartial = () => {
    if (completeness == null || completeness === 'complete' || completeness === 'unknown') {
      completeness = 'partial';
    }
    exactTotal = null;
    totalTrusted = false;
    nextOffset = null;
    more.remove();
    updateStatus();
  };

  const mergeCompleteness = (pageCompleteness) => {
    if (completeness == null) {
      completeness = pageCompleteness;
      return;
    }
    if (pageCompleteness === 'complete') return;
    if (completeness === 'complete' || completeness === 'unknown' || pageCompleteness === 'truncated') {
      completeness = pageCompleteness;
    }
  };

  const resetPaginationForRetry = () => {
    results.replaceChildren();
    loaded = 0;
    nextOffset = 0;
    completeness = null;
    exactTotal = null;
    totalTrusted = true;
  };

  async function restartFromLatest() {
    if (loading || controller.signal.aborted || !sheet.root.isConnected || !isCurrentBinary()) return;
    retryBtn.hidden = true;
    staleAttempts = 0;
    resetPaginationForRetry();
    status.textContent = t('xref.scanning');
    try {
      snapshot = await api.snapshot({ signal:controller.signal });
      if (controller.signal.aborted || !sheet.root.isConnected || !isCurrentBinary()) return;
      await loadNext();
    } catch (error) {
      if (controller.signal.aborted || error?.name === 'AbortError' || !isCurrentBinary()) return;
      status.textContent = isStaleError(error)
        ? pick('解析が進んだため更新が必要です。', 'Analysis advanced; refresh is needed.')
        : pick(`読み込みに失敗しました: ${userError(error)}`, `Failed to load: ${userError(error)}`);
      retryBtn.hidden = false;
    }
  }

  async function loadNext() {
    if (loading || snapshot == null || nextOffset == null) return;
    loading = true;
    retryBtn.hidden = true;
    more.remove();
    const requestedOffset = nextOffset;
    try {
      const page = await api.xrefs(
        snapshot,
        BigInt(target),
        { offset:requestedOffset, limit:pageSize },
        { signal:controller.signal },
      );
      if (controller.signal.aborted || !sheet.root.isConnected || !isCurrentBinary()) return;

      if (page?.snapshotId != null && snapshot?.snapshotId != null && page.snapshotId !== snapshot.snapshotId) {
        if (requestedOffset > 0) {
          staleAttempts += 1;
          if (staleAttempts < maxStaleAttempts) {
            resetPaginationForRetry();
            status.textContent = pick('解析が進んだため、最新の状態で再取得しています…', 'Analysis advanced; retrying with the latest snapshot…');
            snapshot = await api.snapshot({ signal:controller.signal });
            if (controller.signal.aborted || !sheet.root.isConnected || !isCurrentBinary()) return;
            loading = false;
            return await loadNext();
          }
          resetPaginationForRetry();
          nextOffset = null;
          status.textContent = pick('解析が進んだため更新が必要です。', 'Analysis advanced; refresh is needed.');
          retryBtn.hidden = false;
          return;
        }
        if (page?.page?.next != null) {
          snapshot = await api.snapshot({ signal:controller.signal });
          if (controller.signal.aborted || !sheet.root.isConnected || !isCurrentBinary()) return;
        }
      }

      const rowsValid = Array.isArray(page?.value);
      const rows = rowsValid ? page.value : [];
      const pageCompleteness = page?.completeness ?? page?.status?.completeness ?? 'unknown';
      mergeCompleteness(pageCompleteness);

      const pageInfo = page?.page;
      if (!rowsValid || !pageInfo || !Object.hasOwn(pageInfo, 'next')) {
        markPaginationPartial();
        return;
      }

      const rawTotal = pageInfo.total;
      if (pageCompleteness !== 'complete') {
        exactTotal = null;
        totalTrusted = false;
      } else if (rawTotal == null) {
        exactTotal = null;
      } else if (typeof rawTotal !== 'number' || !Number.isSafeInteger(rawTotal)) {
        markPaginationPartial();
        return;
      } else if (!totalTrusted) {
        exactTotal = null;
      } else if (exactTotal == null || exactTotal === rawTotal) {
        if (rawTotal < requestedOffset + rows.length) {
          markPaginationPartial();
          return;
        }
        exactTotal = rawTotal;
      } else {
        markPaginationPartial();
        return;
      }

      appendRows(rows);
      loaded += rows.length;

      const rawNext = pageInfo.next;
      if (rawNext == null) {
        nextOffset = null;
        if (exactTotal != null && loaded < exactTotal) {
          markPaginationPartial();
          return;
        }
        updateStatus();
        return;
      }

      const candidateNext = rawNext;
      const expectedNext = requestedOffset + rows.length;
      if (typeof candidateNext !== 'number' || !Number.isSafeInteger(candidateNext) ||
          candidateNext <= requestedOffset || candidateNext !== expectedNext ||
          (exactTotal != null && candidateNext >= exactTotal)) {
        markPaginationPartial();
        return;
      }

      nextOffset = candidateNext;
      const remaining = exactTotal == null ? pageSize : Math.min(pageSize, exactTotal - loaded);
      more.replaceChildren();
      more.append(el('div', null, t('search.showMore', { n:remaining })));
      results.append(more);
      updateStatus();
    } catch (error) {
      if (controller.signal.aborted || error?.name === 'AbortError' || !isCurrentBinary()) return;
      if (isStaleError(error)) {
        staleAttempts += 1;
        if (staleAttempts < maxStaleAttempts) {
          resetPaginationForRetry();
          status.textContent = pick('解析が進んだため、最新の状態で再取得しています…', 'Analysis advanced; retrying with the latest snapshot…');
          try {
            snapshot = await api.snapshot({ signal:controller.signal });
            if (controller.signal.aborted || !sheet.root.isConnected || !isCurrentBinary()) return;
            loading = false;
            return await loadNext();
          } catch (retryError) {
            if (controller.signal.aborted || retryError?.name === 'AbortError' || !isCurrentBinary()) return;
            status.textContent = pick('解析が進んだため更新が必要です。', 'Analysis advanced; refresh is needed.');
            retryBtn.hidden = false;
            return;
          }
        }
        resetPaginationForRetry();
        nextOffset = null;
        status.textContent = pick('解析が進んだため更新が必要です。', 'Analysis advanced; refresh is needed.');
        retryBtn.hidden = false;
        return;
      }
      if (loaded > 0) {
        updateStatus();
        if (nextOffset != null && sheet.root.isConnected) results.append(more);
      } else {
        status.textContent = pick(`読み込みに失敗しました: ${userError(error)}`, `Failed to load: ${userError(error)}`);
        retryBtn.hidden = false;
      }
      alertDialog(t('search.failed'), userError(error));
    } finally {
      loading = false;
    }
  }

  let autoRefreshTimer = null;
  let lastAutoSnapshotId = null;
  const scheduleAutoRefresh = () => {
    if (controller.signal.aborted || !sheet.root.isConnected || !isCurrentBinary()) return;
    if (completeness === 'complete') return;
    if (loading) {
      if (autoRefreshTimer == null) {
        autoRefreshTimer = setTimeout(() => { autoRefreshTimer = null; scheduleAutoRefresh(); }, 120); // clock-ok: UI debounce for xref auto-refresh; analysis results do not depend on it
      }
      return;
    }
    if (lastAutoSnapshotId != null && snapshot?.snapshotId != null && lastAutoSnapshotId === snapshot.snapshotId && !app?.program) return;
    lastAutoSnapshotId = snapshot?.snapshotId ?? null;
    void restartFromLatest();
  };
  const setupAutoRefreshWatchers = () => {
    if (completeness === 'complete' || autoRefreshCleanup || controller.signal.aborted || !sheet.root.isConnected) return;
    const unsubs = [];
    if (typeof app?.store?.subscribe === 'function') {
      unsubs.push(app.store.subscribe((_s, patch) => {
        if (!patch) return;
        if ('programReady' in patch || 'symbolsReady' in patch || 'symbolsGen' in patch) scheduleAutoRefresh();
      }));
    }
    const onStage = () => scheduleAutoRefresh();
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('hex:auto-analysis-stage', onStage);
      document.addEventListener('hex:wasm-analysis-updated', onStage);
      unsubs.push(() => {
        document.removeEventListener('hex:auto-analysis-stage', onStage);
        document.removeEventListener('hex:wasm-analysis-updated', onStage);
      });
    }
    if (app?.programBusy && typeof app.programBusy.then === 'function') {
      app.programBusy.then(onStage, onStage);
    } else if (!app?.program && typeof app?.ensureProgram === 'function') {
      Promise.resolve(app.ensureProgram()).then(onStage, () => {});
    }
    if (app?.analysisBaseSymbolsReady && typeof app.analysisBaseSymbolsReady.then === 'function') {
      app.analysisBaseSymbolsReady.then(onStage, onStage);
    }
    autoRefreshCleanup = () => {
      if (autoRefreshTimer != null) { clearTimeout(autoRefreshTimer); autoRefreshTimer = null; }
      for (const fn of unsubs) { try { if (typeof fn === 'function') fn(); } catch { recordFallback('navigation:xrefs_cleanup'); } }
    };
  };

  void (async () => {
    try {
      snapshot = await api.snapshot({ signal:controller.signal });
      if (controller.signal.aborted || !sheet.root.isConnected || !isCurrentBinary()) return;
      await loadNext();
      if (completeness !== 'complete') setupAutoRefreshWatchers();
    } catch (error) {
      if (controller.signal.aborted || error?.name === 'AbortError' || !isCurrentBinary()) return;
      status.textContent = isStaleError(error)
        ? pick('解析が進んだため更新が必要です。', 'Analysis advanced; refresh is needed.')
        : pick(`読み込みに失敗しました: ${userError(error)}`, `Failed to load: ${userError(error)}`);
      retryBtn.hidden = false;
      alertDialog(t('search.failed'), userError(error));
    }
  })();
}
