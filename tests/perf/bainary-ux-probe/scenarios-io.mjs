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

export async function runFunctionsSearch({ page, baseUrl, binaryPath, seed, durationMs, timeoutMs }) {
  const rng = createPrng(seed ^ 0x13572468);
  const objcTokens = extractObjcLikeTokensFromBinary(binaryPath);

  await openBinaryInPage(page, baseUrl, binaryPath, timeoutMs);
  await page.evaluate(() => { window.__hexUi?.router?.navigate('/explorer/functions'); });
  await page.waitForSelector('.ui-explorer-controls .ui-search-field', { timeout: timeoutMs });

  const earlyQuery = pickOne(objcTokens, rng) || 'main';
  const earlyStart = Date.now();
  await page.fill('.ui-explorer-controls .ui-search-field', earlyQuery);
  await page.waitForTimeout(200);
  await waitForExplorerIdle(page, Math.min(timeoutMs, 240000)).catch(() => {});
  const earlyMs = Date.now() - earlyStart;

  const earlyInfo = await page.evaluate(() => {
    const host = document.querySelector('.ui-explorer-content');
    if (!host) return { hits: 0, uiState: 'missing' };
    if (host.querySelector('.ui-loading')) return { hits: 0, uiState: 'analyzing' };
    const text = host.textContent || '';
    if (host.querySelector('.ui-empty')) {
      const isAnalyzing = /解析中|復元|analyz|recover|loading/i.test(text);
      return { hits: 0, uiState: isAnalyzing ? 'analyzing' : 'zero-hits' };
    }
    const rows = host.querySelectorAll('.ui-list-row, .ui-row').length;
    return { hits: rows, uiState: rows > 0 ? 'results' : 'zero-hits' };
  });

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
    }).catch(() => false);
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

  const lateStart = Date.now();
  await page.fill('.ui-explorer-controls .ui-search-field', lateQuery);
  await page.waitForTimeout(200);
  await waitForExplorerIdle(page, Math.min(timeoutMs, 120000)).catch(() => {});
  const lateMs = Date.now() - lateStart;

  const lateHits = await page.evaluate(async (q) => {
    const host = document.querySelector('.ui-explorer-content');
    if (!host || host.querySelector('.ui-empty')) return 0;
    const domRows = host.querySelectorAll('.ui-list-row, .ui-row').length;
    try {
      const app = window.__app;
      const ps = await import('/js/analysis/query/product-surface.js');
      const queries = ps.createProductSurfaceQueries(app);
      if (queries) {
        const snap = await queries.snapshot();
        const res = await queries.functions(snap, { text: q }, { offset: 0, limit: 200 });
        if (typeof res?.page?.total === 'number') return res.page.total;
        if (Array.isArray(res?.value)) return Math.max(domRows, res.value.length);
      }
    } catch { /* fall back to DOM count */ }
    return domRows;
  }, lateQuery);

  return {
    earlySearch: {
      query: earlyQuery,
      hits: earlyInfo.hits,
      ms: earlyMs,
      uiState: earlyInfo.uiState,
    },
    lateSearch: {
      query: lateQuery,
      hits: lateHits,
      ms: lateMs,
    },
  };
}

export async function runStringsScan({ page, baseUrl, binaryPath, timeoutMs, collector }) {
  collector.resetHeapPeak();
  await openBinaryInPage(page, baseUrl, binaryPath, timeoutMs);
  await page.evaluate(() => { window.__hexUi?.router?.navigate('/explorer/strings'); });
  await waitForExplorerIdle(page, Math.min(timeoutMs, 120000));

  const rounds = [];
  let continueButtonEffective = false;

  const readRoundState = async () => page.evaluate(async () => {
    const host = document.querySelector('.ui-explorer-content');
    const noteEl = host?.querySelector('.ui-partial-note, .ui-status-notice');
    const noteText = noteEl?.textContent || '';
    const match = noteText.match(/(\d[\d,]*)\s*\/\s*(\d[\d,]*)/);
    let scannedRegions = match ? Number(match[1].replace(/,/g, '')) : null;
    let totalRegions = match ? Number(match[2].replace(/,/g, '')) : null;

    let count = host ? host.querySelectorAll('.ui-list-row, .ui-row').length : 0;
    try {
      const app = window.__app;
      if (app?.analysisQueries) {
        let totalCount = 0;
        let lastStatus = null;
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            const snap = await app.analysisQueries.snapshot();
            let offset = 0;
            totalCount = 0;
            for (let p = 0; p < 500; p++) {
          const res = await app.analysisQueries.strings(snap, { text: '' }, { offset, limit: 200 });
          lastStatus = res?.status || lastStatus;
          if (typeof res?.page?.total === 'number') {
            totalCount = res.page.total;
            break;
          }
          const got = Array.isArray(res?.value) ? res.value.length : 0;
          totalCount += got;
          if (res?.page?.next == null || got === 0) break;
          offset = res.page.next;
        }
            if (totalCount > bestCount) bestCount = totalCount;
            break;
          } catch {
            if (totalCount > bestCount) bestCount = totalCount;
          }
        }
        if (bestCount > count) count = bestCount;
        if (lastStatus) {
          if (typeof lastStatus.scannedCount === 'number' && lastStatus.scannedCount > count) count = lastStatus.scannedCount;
          if (typeof lastStatus.scannedRegions === 'number') scannedRegions = lastStatus.scannedRegions;
          if (typeof lastStatus.totalRegions === 'number') totalRegions = lastStatus.totalRegions;
        }
      }
    } catch { /* ignore */ }

    const btn = Array.from(host?.querySelectorAll('button') || []).find((b) =>
      /続きを調べる|Continue/i.test(b.textContent || ''),
    );
    return {
      scannedRegions,
      totalRegions,
      count,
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
    if (!state.hasContinueButton) break;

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
  const last = rounds[rounds.length - 1] || { scannedRegions: 0, totalRegions: 0, count: 0 };
  return {
    rounds,
    finalCount: last.count ?? 0,
    finalScanned: last.scannedRegions,
    finalTotal: last.totalRegions,
    continueButtonEffective,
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
  const durations = [];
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
      return !/走査中|調べています|scanning/i.test(txt);
    }, { timeout: 15000 }).catch(() => {});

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
    else emptyResults += 1;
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
    medianMs,
  };
}
