/**
 * WO-4 Stage C (L9): Unified Result Limitations ("この結果の制限") UI component.
 *
 * Aggregates `partial` / `reasons[]`, `recordFallback()` telemetry from
 * `js/core/wasm-telemetry.js`, and ARM64 decompiler `engine: 'js'` /
 * `fallbackReason` / `loss_flags` into a single bilingual (ja/en) panel.
 */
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
    ja: 'スキャン上限に達したため、部分的な結果を返しました。',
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
  if (LIMITATION_REASON_CATALOG[key]) {
    return LIMITATION_REASON_CATALOG[key][locale];
  }
  const suffix = key.includes(':') ? key.slice(key.lastIndexOf(':') + 1) : key;
  if (LIMITATION_REASON_CATALOG[suffix]) {
    return LIMITATION_REASON_CATALOG[suffix][locale];
  }
  return LIMITATION_REASON_CATALOG.default[locale];
}

export function collectResultLimitations({
  result = null,
  fallbacks = null,
  includeTelemetry = true,
  lang = 'ja',
} = {}) {
  const items = [];
  const seen = new Set();

  function addItem({ code, feature = 'analysis', count = 1, engine = null, detail = null }) {
    const normCode = String(code || 'unknown');
    const dedupeKey = `${feature}|${normCode}|${engine || ''}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    items.push({
      code: normCode,
      feature: String(feature || 'analysis'),
      count: Number(count) || 1,
      engine,
      detail,
      description: describeLimitationReason(normCode, lang),
    });
  }

  if (result && typeof result === 'object') {
    if (result.engine === 'js') {
      const fb = result.fallbackReason || 'wasm_rejected';
      addItem({
        code: fb,
        feature: 'decompile',
        engine: 'js',
        detail: `engine=js (${fb})`,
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

  const fbSource = fallbacks || (includeTelemetry ? getFallbackCounts() : {});
  for (const [key, count] of Object.entries(fbSource || {})) {
    if (!count || count <= 0) continue;
    const colon = key.indexOf(':');
    const feature = colon > 0 ? key.slice(0, colon) : 'telemetry';
    const code = colon > 0 ? key.slice(colon + 1) : key;
    addItem({ code, feature, count });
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

  const details = doc.createElement('details');
  details.className = 'ui-result-limitations-details';
  if (model.hasLimitations) details.open = true;

  const summary = doc.createElement('summary');
  summary.className = 'ui-result-limitations-summary';
  summary.textContent = `${model.title} (${model.count})`;
  details.appendChild(summary);

  const list = doc.createElement('ul');
  list.className = 'ui-result-limitations-list';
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
  section.appendChild(details);
  return section;
}
