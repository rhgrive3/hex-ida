/* I/O, search, strings-scan, and xrefs-stress probe scenarios. */
import fs from 'node:fs';
import { createPrng, pickOne, sampleWithoutReplacement } from './prng.mjs';

export async function openBinaryInPage(page, baseUrl, binaryPath, timeoutMs = 120000, { waitForFunctions = true } = {}) {
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
  await page.waitForSelector('#file-input', { state: 'attached', timeout: timeoutMs });
  await page.waitForFunction(() => Boolean(window.__app && window.__hexUi?.router), { timeout: timeoutMs });
  const startMs = Date.now();
  await page.setInputFiles('#file-input', binaryPath);
  await page.waitForFunction(() => Boolean(window.__app?.store?.get?.('fileInfo')) && document.querySelector('#loading')?.hidden === true, { timeout: timeoutMs });
  await page.evaluate(() => { for (const b of document.querySelectorAll('#overlays .sheet .sheet-done')) b.click(); });
  if (waitForFunctions) {
    await page.waitForFunction(() => (window.__app?.symbols?.functionCount || 0) > 0, { timeout: timeoutMs }).catch(() => {});
    await page.evaluate(() => { for (const b of document.querySelectorAll('#overlays .sheet .sheet-done')) b.click(); });
  }
  return startMs;
}

function extractObjcLikeTokensFromBinary(binaryPath, maxTokens = 400) {
  const tokens = [];
  const seen = new Set();
  const buf = fs.readFileSync(binaryPath);
  // Scan ASCII null-terminated strings looking like ObjC selectors or class/method names.
  let start = -1;
  for (let i = 0; i < buf.length && tokens.length < maxTokens; i++) {
    const b = buf[i];
    if (b >= 0x20 && b <= 0x7e) {
      if (start < 0) start = i;
    } else {
      if (start >= 0 && b === 0) {
        const len = i - start;
        if (len >= 6 && len <= 64) {
          const s = buf.toString('ascii', start, i);
          if (/^[a-z][A-Za-z0-9_]{3,30}:[A-Za-z0-9_:]*$/.test(s) || /^-[\[][A-Za-z_][A-Za-z0-9_]+ [A-Za-z0-9_:]+[\]]$/.test(s)) {
            const clean = s.replace(/^[-+]\[\S+\s+/, '').replace(/\]$/, '').split(':')[0];
            if (clean.length >= 5 && !seen.has(clean)) {
              seen.add(clean);
              tokens.push(clean);
            }
          }
        }
      }
      start = -1;
    }
  }
  return tokens;
}

async function waitForExplorerIdle(page, timeoutMs = 60000) {
  await page.waitForFunction(() => {
    const host = document.querySelector('.ui-explorer-content');
    if (!host || host.querySelector('.ui-loading')) return false;
    return Boolean(host.querySelector('.ui-virtual-list, .ui-list-row, .ui-row, .ui-empty, .ui-error'));
  }, { timeout: timeoutMs });
}

export async function runLoadIo({ page, baseUrl, binaryPath, durationMs, timeoutMs, collector }) {
  await page.evaluate(() => window.__hexUxProbe?.reset?.());
  collector.resetHeapPeak();
  const startMs = await openBinaryInPage(page, baseUrl, binaryPath, timeoutMs);
  await page.evaluate(() => { window.__hexUi?.router?.navigate('/explorer/functions'); });

  let objcReadyMs = null;
  const deadline = Date.now() + durationMs;
  while (Date.now() < deadline) {
    if (objcReadyMs === null) {
      const hasObjc = await page.evaluate(() => {
        const rows = document.querySelectorAll('.ui-explorer-content .ui-list-row, .ui-explorer-content .ui-row');
        for (const r of rows) {
          if (/[-+]\[[^\]]+\]/.test(r.textContent || '')) return true;
        }
        const syms = window.__app?.symbols;
        if (syms?.funcs?.length > 0 && typeof syms.nameAt === 'function') {
          const step = Math.max(1, Math.floor(syms.funcs.length / 500));
          for (let i = 0; i < syms.funcs.length; i += step) {
            const nm = syms.nameAt(syms.funcs[i]) || '';
            if (/^[-+]\[/.test(nm)) return true;
          }
        }
        return false;
      }).catch(() => false);
      if (hasObjc) objcReadyMs = Date.now() - startMs;
    }
    await collector.sampleHeapNow();
    const remain = deadline - Date.now();
    if (remain <= 0) break;
    await page.waitForTimeout(Math.min(250, remain));
  }

  await collector.sampleHeapNow();
  const snap = await page.evaluate(() => window.__hexUxProbe?.snapshot?.() || {});
  return {
    abortListenerAdds: snap.abortListenerAdds ?? 0,
    abortListenerPeak: snap.abortListenerPeak ?? 0,
    abortListenerTopStacks: snap.abortListenerTopStacks ?? [],
    workerOps: snap.workerOps ?? {},
    readAtCalls: snap.readAtCalls ?? 0,
    heapPeakBytes: collector.getHeapPeakBytes(),
    objcReadyMs,
  };
}

// REG-PROBE-FUNCTION-STATE (bainary-ux-probe.selftest.mjs): "0 results ·
// Indexing…" uses .ui-empty-state. Waiting for .ui-empty timed out after
// 30 seconds and the swallowed timeout looked like a confirmed miss.
async function measureFunctionSearch(page, query, timeoutMs) {
  const selector = '.ui-explorer-controls .ui-search-field';
  const state = await page.evaluateHandle(selector => {
    const field = document.querySelector(selector);
    const host = document.querySelector('.ui-explorer-content');
    if (!field || !host) throw new Error('Missing function explorer');
    const state = { field, host };
    // Playwright can finish filling after a warm query has already rendered.
    // Watch replacements starting at the input event, before the UI listener.
    state.observer = new MutationObserver(records => {
      for (const record of records) for (const node of record.addedNodes) {
        if (node.matches?.('.ui-loading-state')) state.started = true;
        if (node.matches?.('.ui-error-state')) state.error = node.textContent || 'Search failed';
      }
    });
    field.addEventListener('input', () => {
      state.observer.observe(host, { childList:true });
    }, { once:true, capture:true });
    return state;
  }, selector);
  try {
    const started = Date.now();
    await page.fill(selector, query);
    const result = await page.waitForFunction(({ state, query }) => {
      const { field, host } = state;
      if (!field.isConnected || !host.isConnected || field.value !== query) throw new Error('Function search replaced');
      if (state.error) throw new Error(state.error);
      if (!state.started || host.querySelector('.ui-loading-state')) return false;
      const hits = host.querySelectorAll('.ui-list-row, .ui-row').length;
      const empty = host.querySelector('.ui-empty-state');
      const range = host.querySelector('.ui-index-range');
      if (!range || (!hits && !empty)) return false;
      const rangeText = range.textContent.trim();
      const countState = range.dataset.countState || '';
      const partial = Boolean(countState || host.querySelector('.ui-status-notice'));
      const indexing = /Indexing|索引作成中/i.test(countState);
      const count = rangeText.split(' · ')[0].match(/(?:^| of | \/ )([\d,]+) (?:results|件)$/);
      const total = !partial && count ? Number(count[1].replaceAll(',', '')) : null;
      if (!partial && (!Number.isSafeInteger(total) || total < hits || (total === 0) !== Boolean(empty))) {
        throw new Error('Inconsistent function count: ' + rangeText);
      }
      // A virtual list mounts only part of the page. Keep DOM hits separate
      // from the filtered total. A partial miss cannot prove a zero.
      const uiState = hits ? 'results' : indexing ? 'analyzing' : partial ? 'partial' : 'zero-hits';
      return { hits, domHits:hits, uiState, total, complete:!partial, rangeText };
    }, { state, query }, { timeout:Math.min(timeoutMs, 30000) });
    const ms = Date.now() - started;
    try { return { query, ms, ...await result.jsonValue() }; }
    finally { await result.dispose(); }
  } finally {
    await state.evaluate(s => s.observer.disconnect());
    await state.dispose();
  }
}

export async function runFunctionsSearch({ page, baseUrl, binaryPath, seed, durationMs, timeoutMs }) {
  const rng = createPrng(seed ^ 0x13572468);
  const objcTokens = extractObjcLikeTokensFromBinary(binaryPath);

  await openBinaryInPage(page, baseUrl, binaryPath, timeoutMs);
  await page.evaluate(() => { window.__hexUi?.router?.navigate('/explorer/functions'); });
  await page.waitForSelector('.ui-explorer-controls .ui-search-field', { timeout: timeoutMs });

  const earlyQuery = pickOne(objcTokens, rng) || 'main';
  const earlySearch = await measureFunctionSearch(page, earlyQuery, timeoutMs);

  // Clear search and wait for ObjC symbols to settle.
  await page.fill('.ui-explorer-controls .ui-search-field', '');
  const isMachO = await page.evaluate(() => /mach-o/i.test(String(window.__app?.store?.get?.('fileInfo')?.format || '')));
  const waitBudget = isMachO ? Math.min(timeoutMs, Math.max(durationMs * 2, 45000)) : Math.min(timeoutMs, durationMs);
  const waitStart = Date.now();
  while (Date.now() - waitStart < waitBudget) {
    const ready = await page.evaluate(() => {
      const rows = document.querySelectorAll('.ui-explorer-content .ui-list-row, .ui-explorer-content .ui-row');
      for (const r of rows) {
        if (/[-+]\[[^\]]+\]/.test(r.textContent || '')) return true;
      }
      const syms = window.__app?.symbols;
      if (syms?.funcs?.length > 0 && typeof syms.nameAt === 'function') {
        const step = Math.max(1, Math.floor(syms.funcs.length / 1000));
        for (let i = 0; i < syms.funcs.length; i += step) {
          if (/^[-+]\[/.test(syms.nameAt(syms.funcs[i]) || '')) return true;
        }
      }
      return false;
    });
    if (ready) break;
    await page.waitForTimeout(500);
  }

  // Pick a late query from live symbols (prefer ObjC method names, else any function name).
  const candidateNames = await page.evaluate(() => {
    const out = [];
    const syms = window.__app?.symbols;
    if (syms?.funcs?.length > 0 && typeof syms.nameAt === 'function') {
      const len = syms.funcs.length;
      const step = Math.max(1, Math.floor(len / 4000));
      for (let i = 0; i < len && out.length < 500; i += step) {
        const nm = syms.nameAt(syms.funcs[i]) || '';
        if (/^[-+]\[/.test(nm)) out.push(nm);
      }
      if (!out.length) {
        for (let i = 0; i < len && out.length < 200; i += step) {
          const nm = syms.nameAt(syms.funcs[i]) || '';
          if (nm.length >= 4 && !/^sub_[0-9a-fA-F]+$/.test(nm)) out.push(nm);
        }
      }
    }
    if (!out.length) {
      for (const r of document.querySelectorAll('.ui-explorer-content .ui-list-row, .ui-explorer-content .ui-row')) {
        const t = (r.querySelector('.ui-row-title, .title')?.textContent || r.textContent || '').trim();
        if (t.length >= 4) out.push(t);
        if (out.length >= 100) break;
      }
    }
    return out;
  });

  const chosenName = pickOne(candidateNames, rng) || earlyQuery;
  let lateQuery = chosenName;
  const selMatch = chosenName.match(/^[-+]\[[^\s]+\s+([^\]]+)\]$/);
  if (selMatch && selMatch[1]) {
    lateQuery = selMatch[1].split(':')[0] || chosenName;
  } else if (chosenName.length > 24) {
    lateQuery = chosenName.slice(0, 20);
  }

  const lateSearch = await measureFunctionSearch(page, lateQuery, timeoutMs);
  // Preserve the historical late hit count, which may include libraries
  // hidden in the UI. Keep this separate lookup outside the UI timing.
  if (lateSearch.uiState === 'zero-hits') {
    lateSearch.hitsComplete = true;
  } else {
    const count = await page.evaluate(async query => {
      // REG-PROBE-PAGED-HITS (#10296, bainary-ux-probe.selftest.mjs): 1,500
      // matches returned 200 on the first page. Keep API and UI counts separate.
      const queries = window.__app.analysisQueries;
      const lookup = async () => {
        const snapshot = await queries.snapshot();
        let offset = 0;
        for (;;) {
          // The adapter scans from the start for each page. Request its
          // largest page on continuation to bound repeated work.
          const result = await queries.functions(snapshot, { text:query }, { offset, limit:offset ? 5000 : 200 });
          const { total, next } = result?.page ?? {};
          if (Number.isSafeInteger(total) && total >= 0) return { hits:total, hitsComplete:true };
          if (!Array.isArray(result?.value)) throw new Error('Missing function query result');
          const hits = offset + result.value.length;
          if (next == null) {
            return { hits, hitsComplete:false, hitsReason:result.status?.reason ?? 'function-count-incomplete' };
          }
          if (!Number.isSafeInteger(next) || next <= offset || next !== hits) {
            throw new Error('Invalid function query continuation');
          }
          offset = next;
        }
      };
      try {
        return await lookup();
      } catch (error) {
        // Discard every page of the stale snapshot and retry once from zero.
        if (error?.code !== 'ANALYSIS_SNAPSHOT_STALE' && error?.code !== 'analysis-snapshot-stale'
            && error?.name !== 'AnalysisSnapshotStaleError') throw error;
        return lookup();
      }
    }, lateQuery);
    Object.assign(lateSearch, count);
  }
  return { earlySearch, lateSearch };
}

export async function runStringsScan({ page, baseUrl, binaryPath, timeoutMs, collector }) {
  collector.resetHeapPeak();
  await openBinaryInPage(page, baseUrl, binaryPath, timeoutMs);
  await page.evaluate(() => { window.__hexUi?.router?.navigate('/explorer/strings'); });
  await waitForExplorerIdle(page, Math.min(timeoutMs, 120000));

  const rounds = [];
  let continueButtonEffective = false;
  let continuesByItself = false;

  const readRoundState = async () => page.evaluate(async () => {
    const host = document.querySelector('.ui-explorer-content');
    const noteEl = host?.querySelector('.ui-partial-note, .ui-status-notice');
    const noteText = noteEl?.textContent || '';
    const match = noteText.match(/(\d[\d,]*)\s*\/\s*(\d[\d,]*)/);
    let scannedRegions = match ? Number(match[1].replace(/,/g, '')) : null;
    let totalRegions = match ? Number(match[2].replace(/,/g, '')) : null;

    // The list draws only the visible rows. Its query knows how many strings the
    // scanned regions hold; asking for an empty page starts no further scan.
    let count = host ? host.querySelectorAll('.ui-list-row, .ui-row').length : 0;
    let complete = null;
    try {
      const { createProductSurfaceQueries } = await import('/js/analysis/query/product-surface.js');
      const queries = createProductSurfaceQueries(window.__app);
      const res = await queries.strings(await queries.snapshot(), { text: '' }, { offset: 0, limit: 1 });
      const status = res?.status || {};
      complete = (res?.completeness ?? status.completeness) === 'complete';
      count = Math.max(count, Number(res?.page?.total) || 0, Number(status.scannedCount) || 0);
      scannedRegions = status.scannedRegions ?? scannedRegions;
      totalRegions = status.totalRegions ?? totalRegions;
    } catch { /* keep what the screen says */ }

    const btn = Array.from(host?.querySelectorAll('button') || []).find((b) =>
      /続きを調べる|Continue/i.test(b.textContent || ''),
    );
    return {
      scannedRegions,
      totalRegions,
      count,
      complete,
      hasContinueButton: Boolean(btn && !btn.disabled),
    };
  });

  for (let round = 0; round < 20; round++) {
    await collector.sampleHeapNow();
    const state = await readRoundState();
    rounds.push({
      scannedRegions: state.scannedRegions,
      totalRegions: state.totalRegions,
      count: state.count,
    });
    if (
      state.scannedRegions != null
      && state.totalRegions != null
      && state.scannedRegions >= state.totalRegions
    ) {
      break;
    }
    if (!state.hasContinueButton) {
      // The list goes on without a press while it says that it is scanning.
      const scanning = () => page.evaluate(() => !!document.querySelector('.ui-explorer-content .ui-strings-status .ui-loading-state'));
      const until = Date.now() + Math.min(timeoutMs, 120000);
      while (await scanning() && Date.now() < until) await page.waitForTimeout(100);
      if ((await readRoundState()).scannedRegions > state.scannedRegions) { continuesByItself = true; continueButtonEffective = true; continue; }
      break;
    }

    const clicked = await page.evaluate(() => {
      const host = document.querySelector('.ui-explorer-content');
      const btn = Array.from(host?.querySelectorAll('button') || []).find((b) =>
        /続きを調べる|Continue/i.test(b.textContent || ''),
      );
      if (!btn || btn.disabled) return false;
      btn.click();
      return true;
    });
    if (!clicked) break;
    await page.waitForTimeout(300);
    await waitForExplorerIdle(page, Math.min(timeoutMs, 120000)).catch(() => {});
    const after = await readRoundState();
    if (
      (after.scannedRegions != null && state.scannedRegions != null && after.scannedRegions > state.scannedRegions)
      || after.count > state.count
    ) {
      continueButtonEffective = true;
    } else {
      rounds.push({
        scannedRegions: after.scannedRegions,
        totalRegions: after.totalRegions,
        count: after.count,
      });
      break;
    }
  }

  await collector.sampleHeapNow();
  const finalState = await readRoundState();
  const closing = { scannedRegions: finalState.scannedRegions, totalRegions: finalState.totalRegions, count: finalState.count };
  if (JSON.stringify(closing) !== JSON.stringify(rounds[rounds.length - 1])) rounds.push(closing);
  const last = rounds[rounds.length - 1] || { scannedRegions: 0, totalRegions: 0, count: 0 };
  return {
    rounds,
    finalCount: last.count ?? 0,
    finalScanned: last.scannedRegions,
    finalTotal: last.totalRegions,
    complete: finalState.complete,
    continueButtonEffective,
    continuesByItself,
    heapPeakBytes: collector.getHeapPeakBytes(),
  };
}

export async function runXrefsStress({ page, baseUrl, binaryPath, seed, timeoutMs, collector }) {
  const rng = createPrng(seed ^ 0x24681357);
  await openBinaryInPage(page, baseUrl, binaryPath, timeoutMs);
  await page.evaluate(() => { window.__hexUi?.router?.navigate('/explorer/strings'); });
  await waitForExplorerIdle(page, Math.min(timeoutMs, 120000));

  const stringItems = await page.evaluate(async () => {
    const out = [];
    const app = window.__app;
    const ps = await import('/js/analysis/query/product-surface.js');
    const queries = ps.createProductSurfaceQueries(app);
    if (queries) {
      for (let attempt = 0; attempt < 3 && out.length === 0; attempt++) {
        try {
          const snap = await queries.snapshot();
          const res = await queries.strings(snap, { text: '' }, { offset: 0, limit: 200 });
          const rows = Array.isArray(res?.value) ? res.value : [];
          for (const r of rows) {
            if (r?.addr != null) out.push({ addr: String(r.addr), text: String(r.text || '') });
          }
        } catch { /* retry or fallback below */ }
      }
    }
    if (!out.length) {
      for (const row of document.querySelectorAll('.ui-explorer-content .ui-list-row, .ui-explorer-content .ui-row')) {
        const txt = row.textContent || '';
        const m = txt.match(/0x[0-9a-fA-F]+/);
        if (m) out.push({ addr: BigInt(m[0]).toString(), text: txt.slice(0, 60) });
      }
    }
    return out;
  });

  const sampled = sampleWithoutReplacement(stringItems, 20, rng);
  // A person can press this at any time, but "nothing refers to it" is only an
  // answer once the references are indexed. Ask twice: at once and when ready.
  const early = await askXrefs({ page, collector, sampled });
  const indexStart = Date.now();
  const indexReady = await page.waitForFunction(() => window.__app?.program?.graphCompleteness?.refsComplete === true,
    { timeout: Math.min(timeoutMs, 120000) }).then(() => true, () => false);
  const indexWaitMs = Date.now() - indexStart;
  const late = await askXrefs({ page, collector, sampled });
  return { ...late, early: { emptyResults: early.emptyResults, nonEmptyResults: early.nonEmptyResults, unfinished: early.unfinished, medianMs: early.medianMs },
    indexReady, indexWaitMs };
}

/** Opens References on each item and compares an empty list with the program index. */
async function askXrefs({ page, collector, sampled }) {
  const durations = [];
  let unfinished = 0;
  let missedResults = 0;
  let staleErrors = 0;
  let emptyResults = 0;
  let nonEmptyResults = 0;

  for (const item of sampled) {
    const staleBefore = collector.getStaleErrors();
    const t0 = Date.now();

    await page.evaluate(async (addrStr) => {
      const panels = await import('/js/ui/panels/navigation.js');
      panels.showXrefs?.(window.__app, BigInt(addrStr));
    }, item.addr);

    await page.waitForFunction(() => {
      const sheet = document.querySelector('#overlays .sheet:not(.parked)');
      if (!sheet) return false;
      const hint = sheet.querySelector('.hint:not(:first-child)') || sheet.querySelectorAll('.hint')[1];
      const txt = hint?.textContent || '';
      return !/走査中|探しています|調べています|作成中|再取得|待って|scanning|looking|building|retrying|waiting/i.test(txt);
    }, { timeout: 15000 }).catch(() => { unfinished += 1; });

    const elapsed = Date.now() - t0;
    durations.push(elapsed);

    const staleAfter = collector.getStaleErrors();
    if (staleAfter > staleBefore) staleErrors += (staleAfter - staleBefore);

    const rowCount = await page.evaluate(() => {
      const sheet = document.querySelector('#overlays .sheet:not(.parked)');
      if (!sheet) return 0;
      const items = sheet.querySelectorAll('ul li').length;
      const closeBtn = sheet.querySelector('.sheet-done, button[aria-label*="閉"], button[aria-label*="Close"]');
      if (closeBtn) closeBtn.click();
      return items;
    });

    await page.keyboard.press('Escape').catch(() => {});
    await page.waitForTimeout(50);

    if (rowCount > 0) nonEmptyResults += 1;
    else {
      emptyResults += 1;
      const known = await page.evaluate((addr) => window.__app?.program?.refSitesTo?.(BigInt(addr), 1n, 1)?.length || 0, item.addr);
      if (known > 0) missedResults += 1;
    }
  }

  const sorted = durations.slice().sort((a, b) => a - b);
  const medianMs = sorted.length
    ? (sorted.length % 2 === 1
      ? sorted[(sorted.length - 1) >> 1]
      : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2)
    : 0;

  return {
    trials: sampled.length,
    staleErrors,
    emptyResults,
    nonEmptyResults,
    missedResults,
    unfinished,
    medianMs,
  };
}
