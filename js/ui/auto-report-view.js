// @ts-check
import { goalFromPreset } from '../goals.js';
import { pick } from '../i18n.js';
import { canonicalClaimVerdict } from '../analysis/query/product-surface.js';

// REG-RESULT-INVESTIGATION (tests/ui/browser.mjs and
// tests/ui/investigation-candidate-presentation.test.mjs): a location
// without an address still has a goal. Resolve its ID from the live
// registry; never run a restored object's matchers or infer a jump.
export function reportPreset(item) {
  const goal = item?.goal;
  return goal?.isPreset === true && !goal.free ? goalFromPreset(goal.id) : null;
}

// REG-AUTO-OUTCOME (tests/issue-2528-canonical-claims.mjs): the automatic
// report lists the same pin in confirmed, pinned and a goal's .pinned.
// Keep canonical pages and detail IDs intact. Restored copies can lose
// object identity, so compare the target, verdict and supporting records.
function pinIdentity(pin) {
  const top = pin?.top;
  if (!pin?.goal?.id || !top?.key || !pin.verdict || pin.claimId || pin.id || pin.key
      || pin.contradictions?.length || pin.assumptions?.length) return null;
  const parts = [pin.goal.id, top.key, top.addr, pin.verdict, pin.evidenceIds, top.why, top.evidence, pin.summary];
  try {
    return JSON.stringify(parts, (_, value) => typeof value === 'bigint' ? String(value) : value);
  } catch (error) {
    // Never merge or discard an imported row whose evidence cannot be compared.
    if (error instanceof TypeError || error instanceof RangeError) return null;
    throw error;
  }
}

export function groupReportRows(rows, sourceOf = row => row) {
  const main = [], candidates = [], references = [], secondary = [];
  const pins = new Set();
  for (const row of rows) {
    const item = sourceOf(row);
    const key = pinIdentity(item);
    if (key && pins.has(key)) continue;
    if (key) pins.add(key);
    if (item && canonicalClaimVerdict(item) === 'unverified' && !item.contradictions?.length
        && !item.evidenceIds?.length && !item.summary && !item.description && !item.detail) {
      const linked = pinIdentity(item.pinned);
      if (linked && item.goal?.id === item.pinned.goal.id && pins.has(linked)
          && !item.verdict && !item.claimId && !item.id && !item.key) continue;
      // A ranked goal (even a sole name match) is a lead. Likewise,
      // a string reference proves use of that text, not the goal itself.
      if (item.goal && (item.best || item.verdict === 'ambiguous')) {
        candidates.push(row);
        continue;
      }
      if (item.status === 'referenced' && item.actionable === true && item.users?.length) {
        references.push(row);
        continue;
      }
      if (item.status === 'unreferenced' && item.actionable === false
          && Array.isArray(item.users) && !item.users.length) {
        secondary.push(row);
        continue;
      }
    }
    main.push(row);
  }
  return { main, candidates, references, secondary };
}

// REG-SAVED-VALUE-ANSWER (tests/saved-value-answer.test.mjs): the place that a
// saved value has, the instruction that writes it and the function around it.
// The exported report left these answers out, and the result page said that no
// explanation was recorded, because neither has an address of its own.
export function savedPlace(top) {
  if (top?.kind !== 'location' || !top.fromSave || top.base == null || top.offset == null) return null;
  const site = top.sites?.[0], hex = value => typeof value === 'bigint' && value >= 0n ? `0x${value.toString(16).toUpperCase()}` : null;
  const below = typeof top.offset === 'bigint' && top.offset < 0n, offset = hex(below ? -top.offset : top.offset);
  return offset && { label:`${top.base} ${below ? '-' : '+'} ${offset}`, write:hex(site?.firstStore), addr:hex(site?.addr) && site.addr };
}

export function reportSections(t) {
  return [
    ['candidates', t('未確認の候補', 'Unverified candidates')],
    ['references', t('参照のある手がかり', 'Referenced leads')],
    ['secondary', t('参照元が未確認の手がかり', 'Leads without known references')],
  ];
}

const STRUCTURAL_REASONS = {
  'value-form':['受け取った量で値を書き換える形（何の値かは不明）', 'Changes a stored value by a given amount (which value is unknown)'],
  'threshold-coefficient':['閾値表の係数から整数を計算（用途は未確認）', 'Computes an integer using a threshold-table coefficient (purpose unverified)'],
  'threshold-input-return':['呼び出し後の結果レジスタが閾値表の検索キーになる（用途は未確認）', 'Result register after call feeds a threshold-table lookup (purpose unverified)'],
};

// REG-STATE-KEY-NOTE (tests/state-key-rank.test.mjs): the service noted that the
// evidence from stored values was cut or missing, and no screen said so.
/** What the notes of a ranking say about stored-value evidence, or ''. */
export function storedValueNote(notes) {
  if (notes?.includes('pinpoint-failed')) return pick('値の特定に失敗した手順あり（もう一度お試しください）', 'A step of the value search failed (try again)');
  if (notes?.includes('threshold-shape-failed')) return pick('数値の表からの手がかりは取得できず', 'Hints from number tables unavailable');
  return notes?.includes('state-keys-failed') ? pick('保存値からの手がかりは取得できず', 'Stored-value hints unavailable')
    : notes?.includes('state-keys-partial') ? pick('保存値からの手がかりは一部のみ', 'Stored-value hints are partial') : '';
}

export function structuralReason(code, t) {
  return Object.hasOwn(STRUCTURAL_REASONS, code) ? t(...STRUCTURAL_REASONS[code]) : '';
}
