// @ts-check
/**
 * WO-4 Stage C (L9): Unified Result Limitations ("この結果の制限") UI component.
 *
 * Aggregates `partial` / `reasons[]`, optional `recordFallback()` telemetry from
 * `js/core/wasm-telemetry.js` (opt-in per request), and ARM64 decompiler
 * `engine: 'js'` / `fallbackReason` / `loss_flags` into a single bilingual
 * (ja/en) panel with normalized deduplication.
 */
import { incompleteResult, unknownResult } from './unknown-result-display.js';
import { getFallbackCounts } from '../core/wasm-telemetry.js';

export const LIMITATION_REASON_CATALOG = Object.freeze({
  budget_exhausted: {
    ja: '作業予算の上限に達したため、解析を途中で区切りました（続きから再開できます）。',
    en: 'Analysis paused after reaching the work budget limit (can be resumed).',
  },
  wasm_rejected: {
    ja: 'WASM デコンパイラが関数を拒否したため、JS デコンパイラへ切り替えました。',
    en: 'WASM decompiler rejected the function; fell back to JS decompiler.',
  },
  wasm_unavailable: {
    ja: 'WASM エンジンが利用できないため、代替経路で実行しました。',
    en: 'WASM engine is unavailable; executed using fallback path.',
  },
  wasm_disabled: {
    ja: 'WASM エンジンが無効化されているため、JS 経路で実行しました。',
    en: 'WASM engine is disabled; executed using JS path.',
  },
  wasm_exception: {
    ja: 'WASM 実行中に例外が発生したため、安全にフォールバックしました。',
    en: 'WASM execution threw an exception; safely fell back.',
  },
  aborted: {
    ja: '利用者の操作により解析が中断されました。',
    en: 'Analysis was cancelled by user action.',
  },
  loss_flags_nonzero: {
    ja: '一部の命令または型情報に損失フラグが立っています。',
    en: 'Some instructions or type details were lowered with loss flags.',
  },
  scan_budget_exhausted: {
    ja: '走査上限に達したため、部分的な結果を返しました。',
    en: 'Scan budget exhausted; partial results returned.',
  },
  default: {
    ja: '一部の機能が制限または代替経路で実行されました。',
    en: 'Some features ran with limitations or fallback paths.',
  },
});

export function describeLimitationReason(code, lang = 'ja') {
  const key = String(code || '').trim();
  const locale = lang === 'en' ? 'en' : 'ja';
  if (Object.hasOwn(LIMITATION_REASON_CATALOG, key)) {
    return LIMITATION_REASON_CATALOG[key][locale];
  }
  const suffix = key.includes(':') ? key.slice(key.lastIndexOf(':') + 1) : key;
  if (Object.hasOwn(LIMITATION_REASON_CATALOG, suffix)) {
    return LIMITATION_REASON_CATALOG[suffix][locale];
  }
  return LIMITATION_REASON_CATALOG.default[locale];
}

function normalizeFeatureAndCode(feature, code) {
  let normFeature = String(feature || 'analysis').trim().toLowerCase() || 'analysis';
  let normCode = String(code || 'unknown').trim() || 'unknown';
  const colonIdx = normCode.indexOf(':');
  if (colonIdx > 0) {
    const prefix = normCode.slice(0, colonIdx).trim().toLowerCase();
    const rest = normCode.slice(colonIdx + 1).trim();
    if (rest && (normFeature === 'analysis' || normFeature === 'telemetry' || prefix === normFeature)) {
      normFeature = prefix;
      normCode = rest;
    }
  }
  return {
    feature: normFeature,
    code: normCode,
    dedupeKey: `${normFeature}|${normCode.toLowerCase()}`,
  };
}

export function collectResultLimitations({
  result = null,
  fallbacks = null,
  includeTelemetry = false,
  lang = 'ja',
} = {}) {
  const items = [];
  const byKey = new Map();

  function addItem({ code, feature = 'analysis', count = 1, engine = null, detail = null }) {
    const norm = normalizeFeatureAndCode(feature, code);
    const numCount = Number.isFinite(Number(count)) && Number(count) > 0 ? Number(count) : 1;
    const existing = byKey.get(norm.dedupeKey);
    if (existing) {
      if (numCount > existing.count) existing.count = numCount;
      if (!existing.engine && engine) existing.engine = engine;
      if (!existing.detail && detail) existing.detail = detail;
      return;
    }
    const item = {
      code: norm.code,
      feature: norm.feature,
      count: numCount,
      engine,
      detail,
      description: describeLimitationReason(norm.code, lang),
    };
    byKey.set(norm.dedupeKey, item);
    items.push(item);
  }

  if (result && typeof result === 'object') {
    // REG-RESULT-LOSS: JS alone does not prove a WASM rejection.
    if (result.engine === 'js' || result.fallbackReason) {
      const fb = result.fallbackReason || 'unknown';
      addItem({
        code: fb,
        feature: 'decompile',
        engine: result.engine ?? null,
        detail: result.engine ? `engine=${result.engine}` : null,
      });
    }
    const lossFlags = Number(result.loss_flags ?? result.lossFlags ?? 0) || 0;
    if (lossFlags !== 0) {
      addItem({
        code: 'loss_flags_nonzero',
        feature: 'decompile',
        engine: result.engine ?? null,
        detail: `loss_flags=0x${lossFlags.toString(16)}`,
      });
    }
    for (const reasons of [result.lossReasons, result.status?.lossReasons]) {
      if (Array.isArray(reasons)) for (const code of reasons) {
        if (typeof code === 'string') addItem({ code, feature:'decompile' });
      }
    }
    if (Array.isArray(result.reasons)) {
      for (const r of result.reasons) {
        if (!r) continue;
        if (typeof r === 'string') {
          addItem({ code: r, feature: 'analysis' });
        } else {
          addItem({
            code: r.reason || r.code || 'unknown',
            feature: r.feature || 'analysis',
            engine: r.engine || null,
            detail: r.stage ? `stage=${r.stage}` : (r.detail || null),
          });
        }
      }
    }
  }

  if (!items.length && incompleteResult(result)) {
    addItem({ code:result?.status?.reason || result?.reason || 'incomplete' });
  }

  const fbSource = fallbacks || (includeTelemetry === true ? getFallbackCounts() : null);
  if (fbSource && typeof fbSource === 'object') {
    for (const [key, count] of Object.entries(fbSource)) {
      if (!count || count <= 0) continue;
      const colon = key.indexOf(':');
      const feature = colon > 0 ? key.slice(0, colon) : 'telemetry';
      const code = colon > 0 ? key.slice(colon + 1) : key;
      addItem({ code, feature, count });
    }
  }

  const partial = Boolean(result?.partial === true || items.length > 0);
  const title = lang === 'en' ? 'Result Limitations' : 'この結果の制限';

  return {
    title,
    lang: lang === 'en' ? 'en' : 'ja',
    partial,
    hasLimitations: items.length > 0,
    count: items.length,
    engine: result?.engine ?? null,
    fallbackReason: result?.fallbackReason ?? null,
    loss_flags: Number(result?.loss_flags ?? result?.lossFlags ?? 0) || 0,
    items,
  };
}

export function renderLimitationsPanel(model, { documentImpl = null } = {}) {
  const doc = documentImpl || (typeof document !== 'undefined' ? document : null);
  if (!doc || typeof doc.createElement !== 'function') {
    return null;
  }
  const section = doc.createElement('section');
  section.className = 'ui-result-limitations';
  section.dataset.hasLimitations = model.hasLimitations ? 'true' : 'false';
  section.dataset.partial = model.partial ? 'true' : 'false';
  if (model.partial) section.dataset.certainty = 'unknown';

  const details = doc.createElement('details');
  details.className = 'ui-result-limitations-details';
  if (model.hasLimitations) details.open = true;

  const summary = doc.createElement('summary');
  summary.className = 'ui-result-limitations-summary';
  summary.textContent = `${model.title} (${model.count})`;
  details.appendChild(summary);

  const list = doc.createElement('ul');
  list.className = 'ui-result-limitations-list';
  const label = unknownResult((ja, en) => model.lang === 'ja' ? ja : en);
  section.appendChild(details);
  if (model.partial) {
    const note = doc.createElement('p');
    note.textContent = model.lang === 'ja' ? '未確認部分の結果は' + label + 'です。' : 'Unverified results: ' + label;
    section.appendChild(note);
  }
  for (const item of model.items) {
    const li = doc.createElement('li');
    li.className = 'ui-result-limitations-item';
    li.dataset.feature = item.feature;
    li.dataset.code = item.code;
    const suffix = item.count > 1 ? ` ×${item.count}` : '';
    const extra = item.detail ? ` [${item.detail}]` : '';
    li.textContent = `[${item.feature}:${item.code}]${suffix}${extra} ${item.description}`;
    list.appendChild(li);
  }
  details.appendChild(list);
  return section;
}
