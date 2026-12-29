// @ts-check
// Presentation only. Keep the producer's verdict, evidence and numeric values
// intact. A report can use a different language from the active UI.
import { pick } from '../i18n.js';

export function unknownResult(text = pick) {
  return text('不明', 'Unknown');
}

export function verdictCertainty(verdict) {
  switch (verdict) {
    case 'confirmed': return 'confirmed';
    case 'likely':
    case 'supported': return 'inferred';
    default: return 'unknown';
  }
}

export function incompleteResult(result) {
  const incomplete = state => typeof state === 'string'
    ? /^(?:partial|truncated|unsupported|aborted|cancelled|failed|error|timeout|timed[-_]?out|unverified|unknown)$/i.test(state)
    : state?.complete === false;
  return result?.partial === true || result?.complete === false || result?.truncated === true
    || result?.timedOut === true || result?.failed === true || result?.unsupported === true
    || incomplete(result?.completeness) || incomplete(result?.status) || incomplete(result?.status?.completeness);
}

// REG-RESULT-GAPS (tests/ui/issue-bainary-L5-evidence-tab.test.mjs):
// BigInt(' ') and BigInt(false) are both 0n. A real 0n remains navigable.
export function resultAddress(value) {
  if (typeof value === 'bigint') return value >= 0n ? value : null;
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
  if (typeof value === 'string' && /^(?:0x[0-9a-f]+|[0-9]+)$/i.test(value.trim())) return BigInt(value.trim());
  return null;
}

// REG-RESULT-SWITCH (tests/ui/issue-bainary-L5-evidence-tab.test.mjs):
// IDs and addresses can recur on another slice, even after the last await.
export function onResultSourceChange(app, invalidate) {
  const store = app?.store;
  const file = store?.get?.('fileInfo');
  const slice = store?.get?.('sliceIndex');
  return store?.subscribe?.((_state, patch) => {
    if (!patch) return;
    if ((Object.hasOwn(patch, 'fileInfo') && store.get?.('fileInfo') !== file)
        || (Object.hasOwn(patch, 'sliceIndex') && store.get?.('sliceIndex') !== slice)) invalidate();
  });
}

// REG-RESULT-LOSS (tests/ui/decompiler-provenance-initial-jump.test.mjs):
// #10228's selector holes concern arguments at call sites. They say nothing
// about this function's parameters. Native WASM also publishes semantic:false.
export function decompilerUncertainty(query, text = pick) {
  const value = query?.value ?? query;
  const reasons = new Set();
  for (const list of [value?.lossReasons, query?.status?.lossReasons, value?.warnings]) {
    if (Array.isArray(list)) for (const entry of list) {
      if (typeof entry === 'string') reasons.add(entry.split(':', 1)[0]);
    }
  }
  if (typeof query?.status?.reason === 'string') reasons.add(query.status.reason);
  const fields = [];
  const fallback = value?.engine === 'js' || !!value?.fallbackReason
    || (value?.semantic === false && value.wasmAccelerated !== true && value.engine !== 'wasm');
  const uncertainReturn = reasons.has('ambiguous-return') || reasons.has('unmodeled-arm64-wide-integer-return')
    || reasons.has('dropped-tail-call');
  if (uncertainReturn) fields.push(text('戻り値', 'return value'));
  if (reasons.has('unknown-call-arguments')) fields.push(text('一部の呼び出しの引数', 'some call arguments'));
  if (reasons.has('unresolved-indirect-call')) fields.push(text('間接呼び出し先', 'indirect call target'));
  if (reasons.has('linked-storage-source-type-unproven')) fields.push(text('格納データの型', 'stored type'));
  if (reasons.has('function-end-unproven')) fields.push(text('関数の終端', 'function end'));
  if (fallback) fields.push(text('簡易版の復元精度', 'fallback decompiler accuracy'));
  if (!fields.length && (incompleteResult(query) || incompleteResult(value) || value?.lossFlags
      || value?.lossReasons?.length || query?.status?.lossReasons?.length)) {
    fields.push(text('未解析部分の動作', 'behavior in unanalysed code'));
  }
  return { uncertainReturn, fallback, message: fields.length
    ? text(fields.join('、') + 'は不明です。', 'Unknown: ' + fields.join(', ') + '.') : '' };
}
