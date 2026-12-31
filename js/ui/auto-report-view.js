// @ts-check
import { goalFromPreset } from '../goals.js';
import { pick } from '../i18n.js';
import { canonicalClaimVerdict } from '../analysis/query/product-surface.js';
import { reasonText } from './primitives.js';

// #10273: client-side observations cannot establish a server decision.
export function serverDecisionNote(goal) {
  const id = goal?.id;
  const query = String(goal?.text ?? '');
  if (id === 'gacha' || /ガチャ|\bgacha\b/i.test(query)) return pick(
    '抽選結果はサーバー側で決まる場合があります。このファイルだけでは判定場所を確認できません。',
    'The server may determine the draw result. This file alone cannot establish where the decision is made.');
  if (id === 'purchase' || id === 'premium' || /課金|購入|\b(?:purchase|payment|iap)\b/i.test(query)) return pick(
    '購入の承認や利用権の確認はサーバー側で行われる場合があります。このファイルだけでは確認できません。',
    'The server may verify payments or entitlements. This file alone cannot establish the outcome.');
  return '';
}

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
  if (top?.kind !== 'location' || !(top.fromSave || top.masked) || top.base == null || top.offset == null) return null;
  const site = top.sites?.[0], hex = value => typeof value === 'bigint' && value >= 0n ? `0x${value.toString(16).toUpperCase()}` : null;
  const below = typeof top.offset === 'bigint' && top.offset < 0n, offset = hex(below ? -top.offset : top.offset);
  return offset && { label:`${top.base} ${below ? '-' : '+'} ${offset}`, write:hex(site?.firstStore), addr:hex(site?.addr) && site.addr,
    ...(site?.storeCall != null && { storeCall:hex(site.storeCall) }) };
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
/** What the notes of a ranking say about the steps behind it, or ''. A failed
 * step does not hide what another one skipped (REG-PARTIAL-REASON). */
export function storedValueNote(notes, gaps = null) {
  return [
    notes?.includes('pinpoint-failed') && pick('値の特定に失敗した手順あり（もう一度お試しください）', 'A step of the value search failed (try again)'),
    notes?.includes('threshold-shape-failed') && pick('数値の表からの手がかりは取得できず', 'Hints from number tables unavailable'),
    stateKeyNote(notes, gaps),
  ].filter(Boolean).join(pick('、', '; '));
}

function stateKeyNote(notes, gaps) {
  if (notes?.includes('state-keys-failed')) return pick('保存値からの手がかりは取得できず、結果は不明です。', 'Stored-value hints unavailable. Result: Unknown.');
  if (!notes?.includes('state-keys-partial')) return '';
  const base = pick('保存値からの手がかりは一部のみです。残りは不明です。', 'Stored-value hints are partial. Remaining hints: Unknown.');
  const parts = [], n = value => value.toLocaleString();
  const { largeFunctions = 0, partialFunctions = 0, codeBytes = 0, rows = 0, questions = 0 } = gaps ?? {};
  if (largeFunctions) parts.push(pick(`64 KBを超える関数${n(largeFunctions)}個は対象外`, `${n(largeFunctions)} functions over 64 KB were skipped`));
  if (partialFunctions) parts.push(pick(`処理の多い関数${n(partialFunctions)}個以上は途中まで`, `at least ${n(partialFunctions)} complex functions were read in part`));
  if (codeBytes) parts.push(pick(`コードの末尾${megabytes(codeBytes)}は対象外`, `the last ${megabytes(codeBytes)} of code was skipped`));
  if (rows) parts.push(pick(`件数の上限を超えた${n(rows)}件は対象外`, `${n(rows)} records over the limit were skipped`));
  if (questions) parts.push(pick(`${n(questions)}項目は候補が多く途中まで`, `${n(questions)} goals had too many candidates and were read in part`));
  return parts.length ? `${base}${pick('（', ' (')}${parts.join(pick('、', '; '))}${pick('）', ')')}` : base;
}

const megabytes = bytes => {
  const mb = bytes / (1024 * 1024);
  return mb < .1 ? pick('0.1 MB未満', 'less than 0.1 MB') : mb.toFixed(1) + ' MB';
};

/** Limits of the supporting scans. They do not change what `completeness` says
 * about the main analysis, so each one is named here with its amount
 * (REG-PARTIAL-REASON, tests/partial-reason.test.mjs). */
export function supportingGapNotes(gaps) {
  const out = [];
  if (gaps?.numericCodeBytes > 0) out.push(pick(
    `しきい値表などの補助的な走査では、コードの末尾${megabytes(gaps.numericCodeBytes)}を調べていません。`,
    `Supporting scans, such as threshold tables, did not read the last ${megabytes(gaps.numericCodeBytes)} of code.`));
  if (gaps?.swiftWitnessTables > 0) out.push(pick(
    `Swiftのプロトコル実装表${gaps.swiftWitnessTables.toLocaleString()}個は、項目との対応を確定できないため読み取っていません。`,
    `${gaps.swiftWitnessTables.toLocaleString()} Swift protocol implementation tables were not read, because their entries cannot be matched exactly.`));
  if (gaps?.longTexts > 0) out.push(pick(
    `1つで65,535文字を超える文字列${gaps.longTexts.toLocaleString()}個は、目的の手がかりとして調べていません。`,
    `${gaps.longTexts.toLocaleString()} string${gaps.longTexts === 1 ? '' : 's'} longer than 65,535 characters ${gaps.longTexts === 1 ? 'was' : 'were'} not searched for clues.`));
  return out;
}

export const COVERAGE_LABELS = {
  strings: ['文字列走査', 'String scanning'],
  'string-reads': ['文字列の追加読み取り', 'Supplemental string reads'],
  program: ['呼び出し・参照の解析', 'Call and reference analysis'],
  shapes: ['値の使われ方の解析', 'Value-shape analysis'],
  metadata: ['型・クラス情報', 'Type and class metadata'],
  cxx: ['C++のクラス情報', 'C++ class metadata'],
};

export function coverageReason(reason) {
  if (reason === 'result-limit' || reason.endsWith(':result-limit')) {
    return pick('走査の件数上限に達しました。', 'This scan reached its result limit.');
  }
  if (reason.endsWith('-unavailable')) return pick('結果を取得できませんでした。', 'No result was available.');
  if (reason.endsWith('-source-capped')) return pick('解析に取り込む件数の上限に達しました。', 'The analysis reached its input limit.');
  return reasonText(reason) || pick('まだ確認できていない範囲があります。', 'Some coverage is still missing.');
}

/** One sentence for each part of the main analysis that is not finished.
 * REG-PARTIAL-REASON (tests/partial-reason.test.mjs): the Results page only
 * said that the results were partial, for every game and for every cause. */
export function partialReasons(coverage) {
  const out = [];
  for (const row of Array.isArray(coverage?.lanes) ? coverage.lanes : []) {
    const reasons = (row?.reasons ?? []).filter(reason => typeof reason === 'string');
    const title = Object.hasOwn(COVERAGE_LABELS, row?.lane) ? pick(...COVERAGE_LABELS[row.lane]) : pick('解析', 'Analysis');
    out.push(`${title}: ${[...new Set(reasons.map(coverageReason))].join(' ')}`);
  }
  if (coverage?.truncated) out.push(pick('解析が途中で止まりました。', 'The analysis stopped early.'));
  if (coverage?.statsCapped && !coverage?.lanes?.some(row => row?.lane === 'program')) {
    out.push(pick('呼び出しと参照の集計が途中までです。', 'Call and reference totals are incomplete.'));
  }
  return out;
}

export function structuralReason(code, t) {
  return Object.hasOwn(STRUCTURAL_REASONS, code) ? t(...STRUCTURAL_REASONS[code]) : '';
}
