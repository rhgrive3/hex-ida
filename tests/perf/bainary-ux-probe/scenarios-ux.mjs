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

// A question that was sent while the file was still being read opens its sheet
// late, over the next step. Close it as a user would, and go on.
async function focusCommand(page, timeoutMs) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    try { return await page.click('.ui-global-command', { timeout: 1000 }); }
    catch (error) { if (Date.now() > until) throw error; }
    await closeAnyOverlays(page);
  }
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

    await focusCommand(page, timeoutMs);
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

    await focusCommand(page, timeoutMs);
    await page.fill('.ui-global-command', spec.query);
    await page.waitForTimeout(300);
    // Wide and narrow layouts hide this button. Submit its form instead, so the
    // same handler runs, and say that the button itself could not be pressed.
    const goVisible = await page.isVisible('.ui-command-go');
    if (goVisible) await page.click('.ui-command-go');
    else await page.evaluate(() => { document.querySelector('.ui-global-command').form.requestSubmit(); });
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
      goVisible,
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

    const hex = (addr) => (addr != null ? '0x' + BigInt(addr).toString(16) : null);
    // Evidence that a write was seen: a pinpoint proof or a ranking reason. Both
    // name their rule in `code`; older results had free text in kind and text.
    // A saved key, a timer or a value form only suggests one, so it is counted apart.
    const WRITE = /rmw|store|write|drain-verified|setter-verified|virtual-update|書き換|書込|ストア/i;
    const HINT = /state-key|countdown|value-form/i;
    const evidenceOf = (c) => [...(c?.evidence || []), ...(c?.reasons || [])];
    const label = (r) => (typeof r === 'string' ? r : [r?.code, r?.kind, r?.text].filter(Boolean).join(' '));
    const hopOf = (c) => Math.max(0, Number(c?.hop) || 0,
      ...evidenceOf(c).map((r) => Number(r?.hop ?? r?.detail?.hop) || 0));

    const goalResults = [];
    for (const goal of goals) {
      const t0 = Date.now();
      let res = null, error = null;
      const ac = new AbortController();
      const tid = setTimeout(() => ac.abort('goal-timeout'), 60000);
      // A person's click resolves the preset first; the raw table row has no terms.
      try { res = await svc.investigate(goalsMod.goalFromPreset?.(goal.id) ?? goal, { signal: ac.signal }); }
      catch (e) { error = String(e?.code || e?.name || e?.message || e); }
      finally { clearTimeout(tid); }
      const ms = Date.now() - t0;
      const pin = res?.pin;
      const candidates = Array.isArray(pin?.candidates) && pin.candidates.length
        ? pin.candidates : (Array.isArray(res?.ranked?.candidates) ? res.ranked.candidates : []);

      const seenAddrs = new Set();
      let duplicateAddresses = 0;
      let writeEvidenceCount = 0;
      let writeHintCount = 0;
      let maxHop = 0;
      const top10 = candidates.slice(0, 10).map((c) => {
        const address = hex(c?.addr);
        if (address) {
          if (seenAddrs.has(address)) duplicateAddresses += 1;
          seenAddrs.add(address);
        }
        const rows = evidenceOf(c).map(label);
        if (rows.some((row) => WRITE.test(row))) writeEvidenceCount += 1;
        else if (rows.some((row) => HINT.test(row))) writeHintCount += 1;
        maxHop = Math.max(maxHop, hopOf(c));
        return { address, name: c?.name || c?.key || (address ? `sub_${address.slice(2)}` : ''),
          offset: c?.offset != null ? String(c.offset) : null, reasons: [...new Set(rows)].slice(0, 8) };
      });

      // The answer itself: which value, and the instruction that writes it.
      const writes = (pin?.changeSites || []).filter((site) => site?.stores);
      goalResults.push({
        goalId: goal.id,
        ms,
        error,
        answer: pin?.top ? {
          kind: pin.kind, verdict: pin.verdict, className: pin.top.className ?? null, name: pin.top.name ?? pin.top.key ?? null,
          address: hex(pin.top.addr), offset: pin.top.offset != null ? String(pin.top.offset) : null,
          writeSites: writes.length, firstWrite: hex(writes[0]?.firstStore ?? (writes[0]?.loads === 0 ? writes[0].first : null)), firstWriteFunction: hex(writes[0]?.addr),
        } : null,
        ranked: (res?.ranked?.candidates || []).slice(0, 10).map((c) => hex(c?.addr)),
        top10,
        duplicateAddresses,
        distinctFunctions: seenAddrs.size,
        writeEvidenceCount,
        writeHintCount,
        maxHop,
      });
    }

    return {
      goals: goalResults,
      duplicateCategoryLabels,
      // A value (class or object, offset) together with a write instruction.
      goalsWithWriteSite: goalResults.filter((g) => g.answer?.offset != null && g.answer.writeSites > 0).length,
      goalsFailed: goalResults.filter((g) => g.error).map((g) => `${g.goalId}: ${g.error}`),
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
          const res = await svc.investigate(goalsMod.goalFromPreset?.(g.id) ?? g, {});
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

    const texts = await page.evaluate(() => {
      const host = document.querySelector('.ui-route-host:not([hidden]), .ui-quickstart-host:not([hidden])');
      return [host, document.querySelector('.addrbar')].filter(Boolean).map(root => root.innerText);
    });
    observations.push(...countObservations(route, texts));

    if (route === '/advanced') {
      const row = page.locator('.ui-route-host:not([hidden]) .ui-action-row').filter({ hasText: /ファイル情報|File information/i });
      await row.click({ timeout: timeoutMs });
      const sheet = page.locator('#overlays .sheet:not(.parked) .kv-row');
      await sheet.first().waitFor({ timeout: timeoutMs });
      const fields = await sheet.evaluateAll(rows => rows.map(r =>
        [r.querySelector('.k')?.textContent, r.querySelector('.v')?.textContent].join(' ')));
      observations.push(...countObservations('/advanced#file-info', fields));
      await closeAnyOverlays(page);
    }
  }

  return summarizeCounts(observations);
}

// REG-PROBE-COUNT-SCOPE (issue-bainary-L5-canonical-counts.test.mjs). One run
// opens one binary. Only explicit totals have a common subject across routes.
// A nearby label in another field or row may refer to an entirely different item.
const sizeLabels = [
  [/^(?:ファイルサイズ|File size)$/i, 'ファイルサイズ'],
  [/^(?:選択中スライスのサイズ|Selected slice size)$/i, 'スライスサイズ'],
  [/^(?:実行可能領域の合計サイズ|Executable regions total size)$/i, '実行可能領域サイズ'],
  [/^(?:コードサイズ|Code size)$/i, 'コードサイズ'],
];
const functionLabels = [
  [/^(?:関数（自動検出）|Functions \(auto-detected\))$/i, '関数（自動検出）'],
  [/^(?:呼び出しグラフの関数ノード|Call-graph function nodes)$/i, '呼び出しグラフの関数ノード'],
  [/^(?:シンボル表の関数・名前|Symbol table entries)$/i, 'シンボル表の関数・名前'],
  [/^(?:内部関数数?|Internal functions?)$/i, '内部関数数'],
  [/^(?:総関数数?|Total functions?)$/i, '総関数数'],
];

export function countObservations(route, texts) {
  const found = [];
  const size = /(\d[\d,]*(?:\.\d+)?)\s*(バイト|bytes?\b|[KMGT]i?B\b)/gi;
  for (const text of texts) {
    for (const line of text.split('\n')) {
      const partial = /増加中|索引作成中|解析途中|初期件数|一部の結果|総件数は不明|still growing|indexing|in progress|initial|partial|total: unknown/i.test(line);
      for (const part of line.split('·')) {
        const field = part.trim();
        let end = 0, label = null;
        for (const m of field.matchAll(size)) {
          const key = field.slice(end, m.index).trim().replace(/[：:]$/, '');
          // Only a parenthesized byte value inherits the preceding size label.
          if (key !== '(') label = sizeLabels.find(([re]) => re.test(key))?.[1];
          found.push({ route, label: label || 'サイズ', value: m[1] + ' ' + m[2] });
          end = m.index + m[0].length;
        }
        if (end) continue;
        const m = field.match(/(\d[\d,]*)/);
        if (!m) continue;
        const key = field.replace(m[0], '').replace(/件$|（推定）$|\(inferred\)$/i, '').trim().replace(/[：:]$/, '');
        label = functionLabels.find(([re]) => re.test(key))?.[1];
        if (/^(関数|Functions)$/i.test(key) && /· (ライブラリ以外|Non-library) /i.test(line)) label = '関数（自動検出）';
        if (!label && !/\d\s*(?:functions?\b|件)/i.test(field)) continue;
        if (!label && !/関数|functions?/i.test(field)) continue;
        found.push({ route, label: partial || !label ? '関数' : label, value: m[1] });
      }
    }
  }
  return found;
}

// sizeText (js/format.js) uses powers of 1024 and rounds scaled values.
// Compare the intersection of possible byte ranges, keeping exact counts exact.
function countRange(value) {
  const [number, unit] = value.replaceAll(',', '').split(' ');
  const n = Number(number);
  const power = unit && 'KMGT'.indexOf(unit[0].toUpperCase()) + 1;
  if (!power) return [n, n];
  const scale = 1024 ** power;
  const decimals = number.split('.')[1]?.length ?? 0;
  if (decimals === 0 && n < 100) return [n * scale, n * scale];
  const halfStep = 0.5 / 10 ** decimals;
  return [Math.ceil((n - halfStep) * scale), Math.ceil((n + halfStep) * scale) - 1];
}

export function summarizeCounts(observations) {
  const byLabel = new Map();
  let unlabeledAmbiguous = 0;
  for (const obs of observations) {
    if (obs.label === '関数' || obs.label === 'サイズ') {
      unlabeledAmbiguous += 1;
      continue;
    }
    if (!byLabel.has(obs.label)) byLabel.set(obs.label, new Set());
    byLabel.get(obs.label).add(obs.value);
  }

  const conflicts = [];
  for (const [label, vals] of byLabel.entries()) {
    let min = 0, max = Infinity;
    for (const value of vals) {
      const [low, high] = countRange(value);
      min = Math.max(min, low);
      max = Math.min(max, high);
    }
    if (vals.size > 1 && min > max) {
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
  let timedOut = 0;
  const functionsByCode = Object.create(null);
  const fallbackFunctions = [];
  // Functions that the engine rejected, whatever the screen then shows.
  const rejectedFunctions = [];
  const rejections = () => page.evaluate(() => Object.entries(window.__hexUxProbe?.fallbacks?.() || {})
    .reduce((sum, [key, count]) => sum + (key.startsWith('decompile:') ? count : 0), 0));
  let rejectedBefore = await rejections();

  for (const fn of sample) {
    await page.evaluate((addr) => {
      window.__hexUi?.router?.navigate(`/function/${addr}/pseudocode`);
    }, fn.addr);

    await page.waitForFunction(() => {
      const host = document.querySelector('.ui-route-host:not([hidden])');
      if (!host) return false;
      return Boolean(host.querySelector('.ui-pseudocode, .ui-error, .ui-empty'));
    }, { timeout: 10000 }).catch(() => { timedOut += 1; });

    const info = await page.evaluate(() => {
      const host = document.querySelector('.ui-route-host:not([hidden])');
      if (!host) return { fallback: false, reason: null, preludeVisible: false, codes: [] };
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
      // The panel for copying lists every loss as a code, one per line.
      const codes = [...new Set(noticeRaw.split('\n').slice(1).map((line) => line.trim().replace(/:(?:0x[0-9a-f]+|\d+)$/i, '')).filter(Boolean))];
      return { fallback: isFallback, reason, preludeVisible, codes };
    });

    const rejectedNow = await rejections();
    if (rejectedNow > rejectedBefore) rejectedFunctions.push('0x' + BigInt(fn.addr).toString(16));
    rejectedBefore = rejectedNow;
    for (const code of info.codes) functionsByCode[code] = (functionsByCode[code] || 0) + 1;
    if (info.fallback) {
      fallbackCount += 1;
      fallbackFunctions.push({ address: '0x' + BigInt(fn.addr).toString(16), codes: info.codes });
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
    functionsByCode,
    fallbackFunctions,
    rejectedFunctions,
    timedOut,
    objcClassMethodFallbackCount,
    preludeVisibleByDefault,
  };
}
