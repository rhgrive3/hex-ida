/* Omnibox, pinpoint, evidence, counts, and decompile-sample probe scenarios. */
import { createPrng, pickOne, sampleWithoutReplacement } from './prng.mjs';
import { openBinaryInPage } from './scenarios-io.mjs';

async function closeAnyOverlays(page) {
  for (let i = 0; i < 6; i++) {
    const hasOverlay = await page.evaluate(() => {
      const sheet = document.querySelector('#overlays .sheet:not(.parked)');
      const backdrop = document.querySelector('#overlays .backdrop');
      if (!sheet && !backdrop) return false;
      const done = sheet?.querySelector('.sheet-done, .sheet-close, button[aria-label*="Close"], button[aria-label*="閉"]');
      if (done) done.click();
      else if (backdrop) backdrop.click();
      return true;
    });
    if (!hasOverlay) break;
    await page.keyboard.press('Escape').catch(() => {});
    await page.waitForTimeout(60);
  }
  await page.evaluate(() => {
    const overlays = document.querySelector('#overlays');
    if (overlays && !overlays.querySelector('.sheet:not(.parked)')) {
      for (const bd of overlays.querySelectorAll('.backdrop')) bd.remove();
    }
  });
}

async function captureDestination(page) {
  return page.evaluate(() => {
    const hash = window.location.hash.replace(/^#/, '') || '/';
    const sheet = document.querySelector('#overlays .sheet:not(.parked)');
    const sheetTitle = sheet?.querySelector('.sheet-title, h2, h3')?.textContent?.trim() || null;
    const rows = sheet
      ? sheet.querySelectorAll('li, .ui-list-row, .ui-row').length
      : document.querySelectorAll('.ui-route-host:not([hidden]) .ui-list-row, .ui-route-host:not([hidden]) .ui-row').length;
    const hostText = (sheet?.textContent || document.querySelector('.ui-route-host:not([hidden])')?.textContent || '').trim();
    const isEmpty = Boolean(document.querySelector('.ui-route-host:not([hidden]) .ui-empty')) || /見つかりません|Nothing found/i.test(hostText);
    const hasNextAction = Boolean(
      document.querySelector('.ui-route-host:not([hidden]) .ui-empty button, .ui-route-host:not([hidden]) .ui-suggestion, #overlays .sheet button'),
    );
    const route = hash.split('?')[0];
    const screenKind = sheet ? `sheet:${sheetTitle || 'overlay'}` : (route.split('/')[1] || 'investigate');
    return {
      route: hash,
      screenKind,
      hits: isEmpty ? 0 : rows,
      isEmpty,
      hasNextAction,
    };
  });
}

export async function runOmniboxMatrix({ page, baseUrl, binaryPath, seed, timeoutMs }) {
  const rng = createPrng(seed ^ 0x9e3779b9);
  await openBinaryInPage(page, baseUrl, binaryPath, timeoutMs);
  await page.waitForTimeout(500);

  const dynamicInputs = await page.evaluate(async () => {
    const app = window.__app;
    const goalsMod = await import('/js/goals.js');
    const goals = Array.isArray(goalsMod.GOALS) ? goalsMod.GOALS : [];

    const functions = [];
    const syms = app?.symbols;
    const funcs = syms?.funcs;
    if (funcs?.length > 0 && typeof syms.nameAt === 'function') {
      const nameCounts = new Map();
      const step = Math.max(1, Math.floor(funcs.length / 2000));
      const sampled = [];
      for (let i = 0; i < funcs.length; i += step) {
        const start = funcs[i];
        const name = syms.nameAt(start) || ('sub_' + BigInt(start).toString(16));
        nameCounts.set(name, (nameCounts.get(name) || 0) + 1);
        sampled.push({ start, name });
      }
      for (const fn of sampled) {
        functions.push({
          addr: '0x' + BigInt(fn.start).toString(16),
          name: fn.name,
          unique: nameCounts.get(fn.name) === 1,
        });
        if (functions.length >= 400) break;
      }
    }

    const externals = [];
    try {
      const pb = await import('/js/ui/product-base.js');
      const ext = typeof pb.externalItems === 'function' ? pb.externalItems(app, '') : [];
      for (const item of ext || []) {
        if (item?.name) externals.push(String(item.name));
        if (externals.length >= 200) break;
      }
    } catch { /* ignore */ }
    if (!externals.length && typeof app?.symbols?.imports === 'function') {
      for (const imp of app.symbols.imports() || []) {
        if (imp?.name) externals.push(String(imp.name));
        if (externals.length >= 200) break;
      }
    }

    return {
      functions,
      externals,
      goals: goals.map((g) => ({ id: g.id, ja: g.ja, en: g.en })),
    };
  });

  const uniqueFns = dynamicInputs.functions.filter((f) => f.unique && !/^sub_[0-9a-fA-F]+$/.test(f.name));
  const pickedAddrFn = pickOne(dynamicInputs.functions, rng);
  const pickedUniqueFn = pickOne(uniqueFns.length ? uniqueFns : dynamicInputs.functions, rng);
  const pickedGoalJa = pickOne(dynamicInputs.goals, rng);
  const pickedGoalEn = pickOne(dynamicInputs.goals, rng);
  const pickedExternal = pickOne(dynamicInputs.externals, rng);

  const casesSpec = [
    { kind: 'address', query: pickedAddrFn?.addr || '0x0' },
    { kind: 'uniqueFunction', query: pickedUniqueFn?.name || pickedAddrFn?.addr || 'main' },
    { kind: 'goalJa', query: pickedGoalJa?.ja || 'HP' },
    { kind: 'goalEn', query: pickedGoalEn?.en || 'HP' },
    { kind: 'japaneseFreeText', query: 'このプログラムの初期設定と通信処理を確認したい' },
    { kind: 'externalSymbol', query: pickedExternal || 'malloc' },
  ];

  const cases = [];
  let inconsistentCount = 0;
  let zeroHitJapaneseCount = 0;

  for (const spec of casesSpec) {
    await closeAnyOverlays(page);
    await page.evaluate(() => { window.__hexUi?.router?.navigate('/investigate'); });
    await page.waitForSelector('.ui-global-command', { timeout: timeoutMs });

    await page.click('.ui-global-command');
    await page.fill('.ui-global-command', spec.query);
    await page.waitForTimeout(300);

    const topItem = await page.evaluate(() => {
      const first = document.querySelector('#ui-command-results .ui-command-result');
      if (!first) return null;
      return {
        title: first.querySelector('.ui-command-result-title')?.textContent?.trim() || '',
        badge: first.querySelector('.ui-command-result-badge')?.textContent?.trim() || '',
        addr: first.querySelector('.ui-command-result-addr')?.textContent?.trim() || '',
      };
    });

    await page.press('.ui-global-command', 'Enter');
    await page.waitForTimeout(450);
    const enterDest = await captureDestination(page);

    await closeAnyOverlays(page);
    await page.evaluate(() => { window.__hexUi?.router?.navigate('/investigate'); });
    await page.waitForSelector('.ui-global-command', { timeout: timeoutMs });

    await page.click('.ui-global-command');
    await page.fill('.ui-global-command', spec.query);
    await page.waitForTimeout(300);
    await page.click('.ui-command-go');
    await page.waitForTimeout(450);
    const goDest = await captureDestination(page);

    const consistent = enterDest.route === goDest.route && enterDest.screenKind === goDest.screenKind;
    if (!consistent) inconsistentCount += 1;
    if (spec.kind === 'japaneseFreeText' && enterDest.isEmpty && !enterDest.hasNextAction) {
      zeroHitJapaneseCount += 1;
    }

    cases.push({
      kind: spec.kind,
      query: spec.query,
      topItem,
      enter: enterDest,
      go: goDest,
      consistent,
    });
  }

  return {
    cases,
    inconsistentCount,
    zeroHitJapaneseCount,
  };
}

export async function runPinpoint({ page, baseUrl, binaryPath, timeoutMs }) {
  await openBinaryInPage(page, baseUrl, binaryPath, timeoutMs);
  await page.evaluate(() => { window.__hexUi?.router?.navigate('/investigate'); });
  await page.waitForTimeout(500);

  const result = await page.evaluate(async () => {
    const app = window.__app;
    const goalsMod = await import('/js/goals.js');
    const invSvcMod = await import('/js/analysis/investigation-service.js');
    const goals = Array.isArray(goalsMod.GOALS) ? goalsMod.GOALS : [];
    const svc = invSvcMod.investigationServiceFor(app);

    const categoryLabels = goals.map((g) => String(g.ja || g.en || g.id));
    const seenLabels = new Set();
    let duplicateCategoryLabels = 0;
    for (const lbl of categoryLabels) {
      if (seenLabels.has(lbl)) duplicateCategoryLabels += 1;
      seenLabels.add(lbl);
    }

    const goalResults = [];
    for (const goal of goals) {
      const t0 = Date.now();
      let res = null;
      try {
        const ac = new AbortController(); const tid = setTimeout(() => ac.abort("goal-timeout"), 20000); try { res = await svc.investigate(goal, { signal: ac.signal }); } finally { clearTimeout(tid); }
      } catch {
        res = null;
      }
      const ms = Date.now() - t0;
      const candidates = Array.isArray(res?.pin?.candidates) && res.pin.candidates.length ? res.pin.candidates : (Array.isArray(res?.ranked?.candidates) ? res.ranked.candidates : []);
      const top10Raw = candidates.slice(0, 10);

      const seenAddrs = new Set();
      let duplicateAddresses = 0;
      let writeEvidenceCount = 0;
      let maxHop = 0;

      const top10 = top10Raw.map((c) => {
        const addrStr = c?.addr != null ? '0x' + BigInt(c.addr).toString(16) : null;
        if (addrStr) {
          if (seenAddrs.has(addrStr)) duplicateAddresses += 1;
          seenAddrs.add(addrStr);
        }
        const reasons = Array.isArray(c?.reasons)
          ? c.reasons.map((r) => (typeof r === 'string' ? r : (r?.text || r?.kind || String(r))))
          : [];
        const hasWrite = Array.isArray(c?.reasons) && c.reasons.some((r) => {
          const kind = typeof r === 'object' && r ? String(r.kind || '') : '';
          const txt = typeof r === 'string' ? r : String(r?.text || '');
          return /store|rmw|write|書き換|書込|ストア/i.test(kind + ' ' + txt);
        });
        if (hasWrite) writeEvidenceCount += 1;
        if (Array.isArray(c?.reasons)) {
          for (const r of c.reasons) {
            if (typeof r === 'object' && r && Number.isFinite(Number(r.hop))) {
              if (Number(r.hop) > maxHop) maxHop = Number(r.hop);
            }
          }
        }
        return {
          address: addrStr,
          name: c?.name || (addrStr ? `sub_${addrStr.slice(2)}` : ''),
          reasons: reasons.slice(0, 8),
        };
      });

      goalResults.push({
        goalId: goal.id,
        ms,
        top10,
        duplicateAddresses,
        distinctFunctions: seenAddrs.size,
        writeEvidenceCount,
        maxHop,
      });
    }

    return {
      goals: goalResults,
      duplicateCategoryLabels,
    };
  });

  return result;
}

export async function runEvidence({ page, baseUrl, binaryPath, seed, timeoutMs, topCandidateAddr = null }) {
  const rng = createPrng(seed ^ 0x55aa55aa);
  await openBinaryInPage(page, baseUrl, binaryPath, timeoutMs);

  let targetAddr = topCandidateAddr;
  if (!targetAddr) {
    targetAddr = await page.evaluate(async (rVal) => {
      const app = window.__app;
      const goalsMod = await import('/js/goals.js');
      const invSvcMod = await import('/js/analysis/investigation-service.js');
      const goals = Array.isArray(goalsMod.GOALS) ? goalsMod.GOALS : [];
      const svc = invSvcMod.investigationServiceFor(app);
      const startIdx = Math.floor(rVal * Math.max(1, goals.length));
      for (let i = 0; i < goals.length; i++) {
        const g = goals[(startIdx + i) % goals.length];
        try {
          const res = await svc.investigate(g, {});
          const top = res?.pin?.candidates?.[0] || res?.ranked?.candidates?.[0];
          if (top?.addr != null) return BigInt(top.addr).toString();
        } catch { /* try next */ }
      }
      const funcs = app?.symbols?.funcs;
      return funcs?.length > 0 ? BigInt(funcs[0]).toString() : null;
    }, rng());
  }

  if (!targetAddr) {
    return {
      opened: { address: null },
      evidenceRows: 0,
      pinpointReasonRows: 0,
      overview: { classification: null, status: null },
      contradictory: false,
    };
  }

  const decimalAddr = targetAddr.startsWith('0x') ? BigInt(targetAddr).toString() : String(targetAddr);
  await page.evaluate((a) => { window.__hexUi?.router?.navigate(`/function/${a}/evidence`); }, decimalAddr);
  await page.waitForFunction(() => {
    const host = document.querySelector('.ui-route-host:not([hidden])');
    return host && !host.querySelector('.ui-loading');
  }, { timeout: Math.min(timeoutMs, 30000) }).catch(() => {});
  await page.waitForTimeout(200);

  const evInfo = await page.evaluate(() => {
    const host = document.querySelector('.ui-route-host:not([hidden])');
    if (!host) return { evidenceRows: 0, pinpointReasonRows: 0 };
    const rows = host.querySelectorAll('.ui-list-row, .ui-row').length;
    const pinpointRows = host.querySelectorAll('[data-pinpoint-reason], .ui-pinpoint-reason').length;
    return { evidenceRows: rows, pinpointReasonRows: pinpointRows };
  });

  await page.evaluate((a) => { window.__hexUi?.router?.navigate(`/function/${a}/overview`); }, decimalAddr);
  await page.waitForFunction(() => {
    const host = document.querySelector('.ui-route-host:not([hidden])');
    return host && !host.querySelector('.ui-loading');
  }, { timeout: Math.min(timeoutMs, 30000) }).catch(() => {});
  await page.waitForTimeout(200);

  const overview = await page.evaluate(() => {
    const host = document.querySelector('.ui-route-host:not([hidden])');
    if (!host) return { classification: null, status: null };
    const rows = [...host.querySelectorAll('.ui-list-row, .ui-row')];
    let classification = null;
    let status = null;
    for (const r of rows) {
      const title = r.querySelector('.ui-row-title, .title')?.textContent?.trim() || '';
      const badge = r.querySelector('.ui-badge, .badge')?.textContent?.trim() || '';
      const sub = r.querySelector('.ui-row-sub, .subtitle')?.textContent?.trim() || '';
      if (!classification && /未分類|不明|分類|UNKNOWN|Unknown|Unclassified|コードの分類/i.test(title + ' ' + sub)) {
        classification = title;
      }
      if (!status && /確認済み|推定|未確認|Confirmed|Likely|Unverified/i.test(badge)) {
        status = badge;
      }
    }
    if (!status) {
      status = host.querySelector('.ui-badge, .badge')?.textContent?.trim() || null;
    }
    return { classification, status };
  });

  const isUnclassified = /未分類|不明|まだ分類できません|unknown|unclassified/i.test(overview.classification || '');
  const isConfirmed = /確認済み|confirmed/i.test(overview.status || '');
  const contradictory = Boolean(isUnclassified && isConfirmed);

  return {
    opened: { address: '0x' + BigInt(decimalAddr).toString(16) },
    evidenceRows: evInfo.evidenceRows,
    pinpointReasonRows: evInfo.pinpointReasonRows,
    overview,
    contradictory,
  };
}

export async function runCounts({ page, baseUrl, binaryPath, seed, timeoutMs }) {
  const rng = createPrng(seed ^ 0x76543210);
  await openBinaryInPage(page, baseUrl, binaryPath, timeoutMs);

  const routeSampleAddr = await page.evaluate(() => {
    const funcs = window.__app?.symbols?.funcs;
    return funcs?.length > 0 ? BigInt(funcs[0]).toString() : '0';
  });

  const routesToVisit = await page.evaluate(async (addr) => {
    const reg = await import('/js/ui/registry.js');
    const out = [];
    for (const r of reg.ROUTES || []) {
      if (r.id === 'explorer') {
        for (const sc of reg.EXPLORER_SCOPES || []) out.push(`/explorer/${sc.id}`);
      } else if (r.id === 'function') {
        out.push(`/function/${addr}/overview`);
      } else if (r.id === 'finding') {
        continue;
      } else {
        out.push(r.pattern.replace(/\/:[^/]+\??/g, ''));
      }
    }
    return [...new Set(out)];
  }, routeSampleAddr || String(Math.floor(rng() * 1)));

  const observations = [];

  for (const route of routesToVisit) {
    await closeAnyOverlays(page);
    await page.evaluate((rt) => { window.__hexUi?.router?.navigate(rt); }, route);
    await page.waitForTimeout(350);

    const routeObs = await page.evaluate((rt) => {
      const found = [];
      const host = document.querySelector('.ui-route-host:not([hidden]), .ui-quickstart-host:not([hidden])');
      const containers = [host, document.querySelector('.addrbar')].filter(Boolean);
      const numUnitRe = /(\d[\d,]*(?:\.\d+)?)\s*(件|functions?|bytes?|KB|KiB|MB|MiB|GB|GiB)/gi;

      for (const root of containers) {
        const text = root.innerText || root.textContent || '';
        const matches = text.matchAll(numUnitRe);
        for (const m of matches) {
          const idx = m.index ?? 0;
          const ctx = text.slice(Math.max(0, idx - 24), Math.min(text.length, idx + m[0].length + 12)).replace(/\s+/g, ' ').trim();
          const unit = m[2];
          let label = null;
          if (/関数|functions?/i.test(ctx)) label = /内部|internal/i.test(ctx) ? '内部関数数' : (/全体|total/i.test(ctx) ? '総関数数' : '関数');
          else if (/bytes?|KB|KiB|MB|MiB|GB|GiB/i.test(unit)) { if (rt.startsWith('/explorer/sections')) label = null; else label = /ファイル|file/i.test(ctx) ? 'ファイルサイズ' : (/実行可能|executable/i.test(ctx) ? '実行可能領域サイズ' : (/スライス|slice/i.test(ctx) ? 'スライスサイズ' : (/コード|code/i.test(ctx) ? 'コードサイズ' : 'サイズ'))); }
          if (label) {
            found.push({ route: rt, label, value: m[1] + ' ' + m[2], context: ctx });
          }
        }
      }
      return found;
    }, route);

    observations.push(...routeObs.map(({ route: rt, label, value }) => ({ route: rt, label, value })));

    if (route === '/advanced') {
      const opened = await page.evaluate(() => {
        const row = [...document.querySelectorAll('.ui-route-host:not([hidden]) .ui-list-row')].find((r) =>
          /ファイル情報|File information/i.test(r.textContent || ''),
        );
        if (!row) return false;
        row.click();
        return true;
      });
      if (opened) {
        await page.waitForTimeout(250);
        const sheetObs = await page.evaluate(() => {
          const out = [];
          const sheet = document.querySelector('#overlays .sheet:not(.parked)');
          if (!sheet) return out;
          for (const li of sheet.querySelectorAll('li')) {
            const keyEl = li.querySelector('.k, .kv-k, .label, .t, span:first-child');
            const rawKey = (keyEl?.textContent || '').replace(/\s+/g, ' ').trim();
            const txt = (li.textContent || '').replace(/\s+/g, ' ').trim();
            if (/関数|Function/i.test(txt)) {
              const m = txt.match(/(\d[\d,]*)/);
              const lbl = rawKey || '関数';
              if (m) out.push({ route: '/advanced#file-info', label: lbl, value: m[1] });
            }
            if (/サイズ|Size/i.test(txt)) {
              const m = txt.match(/(\d[\d,]*(?:\.\d+)?\s*(?:bytes?|KB|KiB|MB|MiB|GB|GiB))/i);
              const lbl = rawKey || 'サイズ';
              if (m) out.push({ route: '/advanced#file-info', label: lbl, value: m[1] });
            }
          }
          return out;
        });
        observations.push(...sheetObs);
        await closeAnyOverlays(page);
      }
    }
  }

  const byLabel = new Map();
  let unlabeledAmbiguous = 0;
  for (const obs of observations) {
    if (obs.label === '関数' || obs.label === 'サイズ') unlabeledAmbiguous += 1;
    if (!byLabel.has(obs.label)) byLabel.set(obs.label, new Set());
    byLabel.get(obs.label).add(obs.value);
  }

  const conflicts = [];
  for (const [label, vals] of byLabel.entries()) {
    if (vals.size > 1) {
      conflicts.push({ label, values: Array.from(vals) });
    }
  }

  return {
    observations,
    conflicts,
    unlabeledAmbiguous,
  };
}

export async function runDecompileSample({ page, baseUrl, binaryPath, seed, timeoutMs }) {
  const rng = createPrng(seed ^ 0xabcdef01);
  await openBinaryInPage(page, baseUrl, binaryPath, timeoutMs);

  // Wait briefly for initial function list + ObjC names if available.
  await page.waitForTimeout(1500);

  const allFunctions = await page.evaluate(() => {
    const syms = window.__app?.symbols;
    const funcs = syms?.funcs;
    const out = [];
    if (funcs?.length > 0) {
      const step = Math.max(1, Math.floor(funcs.length / 8000));
      for (let i = 0; i < funcs.length; i += step) {
        const addr = BigInt(funcs[i]).toString();
        const name = typeof syms.nameAt === 'function' ? String(syms.nameAt(funcs[i]) || '') : '';
        out.push({ addr, name });
      }
    }
    return out;
  });

  const objcClassMethods = allFunctions.filter((f) => f.name.includes('+['));
  const others = allFunctions.filter((f) => !f.name.includes('+['));

  const pickedObjc = sampleWithoutReplacement(objcClassMethods, 50, rng);
  const pickedOther = sampleWithoutReplacement(others, Math.max(0, 200 - pickedObjc.length), rng);
  const sample = [...pickedObjc, ...pickedOther];

  let fallbackCount = 0;
  const fallbackByReason = Object.create(null);
  let objcClassMethodFallbackCount = 0;
  let preludeVisibleByDefault = 0;

  for (const fn of sample) {
    await page.evaluate((addr) => {
      window.__hexUi?.router?.navigate(`/function/${addr}/pseudocode`);
    }, fn.addr);

    await page.waitForFunction(() => {
      const host = document.querySelector('.ui-route-host:not([hidden])');
      if (!host) return false;
      return Boolean(host.querySelector('.ui-pseudocode, .ui-error, .ui-empty'));
    }, { timeout: 10000 }).catch(() => {});

    const info = await page.evaluate(() => {
      const host = document.querySelector('.ui-route-host:not([hidden])');
      if (!host) return { fallback: false, reason: null, preludeVisible: false };
      const notice = host.querySelector('.ui-decompile-notice');
      const noticeSummary = notice?.querySelector('.ui-decompile-notice-text')?.textContent?.trim() || '';
      const noticeRaw = notice?.querySelector('pre')?.textContent?.trim() || '';
      const isFallback = /簡易版の逆コンパイラ|Fallback decompiler/i.test(noticeSummary + ' ' + (notice?.textContent || ''));
      let reason = null;
      if (isFallback) {
        const m = noticeRaw.match(/^reason:\s*(.+)$/m);
        reason = m ? m[1].trim() : (noticeSummary || 'fallback');
      }
      const code = host.querySelector('.ui-pseudocode');
      let preludeVisible = false;
      if (code) {
        const preludeLines = code.querySelectorAll('.ui-pseudocode-line.prelude');
        if (preludeLines.length > 0) {
          preludeVisible = code.classList.contains('show-prelude') || !code.classList.contains('fold-prelude');
        }
      }
      return { fallback: isFallback, reason, preludeVisible };
    });

    if (info.fallback) {
      fallbackCount += 1;
      const rKey = info.reason || 'unknown';
      fallbackByReason[rKey] = (fallbackByReason[rKey] || 0) + 1;
      if (fn.name.includes('+[')) objcClassMethodFallbackCount += 1;
    }
    if (info.preludeVisible) preludeVisibleByDefault += 1;
  }

  return {
    sampled: sample.length,
    fallbackCount,
    fallbackByReason,
    objcClassMethodFallbackCount,
    preludeVisibleByDefault,
  };
}
