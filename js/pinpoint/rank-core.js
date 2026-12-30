// @ts-check
/*
 * Pinpoint ランキング核・停止規則モジュール（Lane L3）。
 *
 * 責務:
 *   - 唯一の prior 計算（narrowedPriorCount）
 *   - 唯一のレーン比較子（byRecallLane）
 *   - 唯一の fuse / sort / decide / D12 未検証ライバル抑止（rankAndDecideFieldCandidates）
 *   - evidence-table.v2.json の自動ロード・calibration / evidenceTable 伝播フック
 *   - §3.5 停止規則つき検証ループ（runStoppingRuleVerification）
 *     - フェーズ A: 全候補（上限 400、recallLane / C++ 含む）の安いアクセサ証明を
 *       verify-adapter.js（WASM バッチ）で 1 回実行（WASM 不在時は fail-closed）
 *     - フェーズ B: deep 走査は「未検証候補の最良ケース（上界）で top と 2 位が
 *       覆り得る」間だけ継続。予算切れは missing: ['verification-budget'] と
 *       未検証候補数を返す
 *   - 単一核エンドツーエンド実行（runFieldPinpointCore）
 *   - verdict 集約（bestVerdict）
 *
 * 非責務:
 *   - 候補収集（L1: js/pinpoint/candidates.js）
 *   - 証拠組み立て（L2: js/pinpoint/evidence-build.js）
 *   - LR 数値定義・校正曲線生成（L4/L8）
 *   - 命令デコード（L5/L7: js/pinpoint/verify-adapter.js）
 */
import {
  FAMILY,
  VERDICT,
  UNVERIFIED_CEIL,
  evidence,
  adapterEvidence,
  automaticEvidenceInputs,
  manualEvidence,
  verdictRank,
  loadEvidenceTableV2,
  isValidatedEvidenceTableV2,
} from '../evidence.js';
import {
  collectFieldCandidates,
  narrowFieldCandidates,
} from './candidates.js';
import {
  buildFieldEvidence,
  upgradeMeasuredStorageEvidence,
} from './evidence-build.js';
import {
  verifyFieldAccessesBatch,
} from './verify-adapter.js';
import { autoVerificationAllowed } from '../analysis/auto-control-wasm.js';
import { autoSlotProofs, autoPickMethods, autoDeepProof } from '../analysis/auto-accessors-wasm.js';
import {
  verifyFunctionHandlesField,
} from '../verify.js';
import {
  pickMethodsToRead,
  groupSites,
} from './location-function.js';

export const MAX_CANDIDATES = 400;
export const FIELD_LIKELY_OPTS = Object.freeze({ allowTrustedTwoGroup: true });

const DEFAULT_VERIFIED_FAMILY_CAP = 4000;
const CONFIRM_MARGIN_LN = Math.log(20);
const LIKELY_MARGIN_LN = Math.log(4);
const LIKELY_P_FLOOR = 0.85;
const DEFAULT_MAX_DEEP_CHECKS = 48;

/* ── evidence-table.v2.json オプションロードフック ───────────────────── */

let cachedV2Table = undefined; // undefined = 未探索, null = 不在/無効, object = ロード済み
let v2LoadPromise = null;

/**
 * js/pinpoint/evidence-table.v2.json を読み、loadEvidenceTableV2() で検証済みの
 * テーブルを返す。無効時は null。
 *
 * REG-EVIDENCE-TABLE-BUNDLED: 以前は import.meta.url からの fetch で読んでいた。
 * 束ねた本番のファイルの隣に JSON は無く、取得の失敗は黙って v1 の重みに落ちたので、
 * bainary-test の「スコア」は、テストでは候補どまりの AcquiredItemPIONAchievementAction._point
 * が本番でだけ「可能性が高い」になった。隣に無いときは、束ねるときに中へ入る import で読む。
 * 期待: 本番でもテストと同じ表を使う。tests/pinpoint-evidence-table-bundle.test.mjs
 */
export async function ensureDefaultEvidenceTableV2() {
  if (cachedV2Table !== undefined) return cachedV2Table;
  if (v2LoadPromise) return v2LoadPromise;
  v2LoadPromise = (async () => {
    let table = null;
    try {
      const node = typeof globalThis !== 'undefined' && /** @type {any} */ (globalThis).process?.versions?.node;
      const source = node
        ? JSON.parse((await import(/** @type {string} */ ('node:fs')))
          .readFileSync(new URL('./evidence-table.v2.json', import.meta.url), 'utf8'))
        : await fetchEvidenceTableV2() ?? (await import('./evidence-table.v2.json')).default;
      table = loadEvidenceTableV2(source);
    } catch {
      table = null;
    }
    if (cachedV2Table === undefined) cachedV2Table = table;
    return cachedV2Table;
  })();
  return v2LoadPromise;
}

async function fetchEvidenceTableV2() {
  try {
    const url = new URL('./evidence-table.v2.json', import.meta.url);
    // The published build gives modules an address that no host answers.
    if (url.hostname.endsWith('.invalid')) return null;
    const resp = await fetch(url);
    return resp?.ok ? await resp.json() : null;
  } catch {
    return null; // A bundle has no such file, or its host answers with a page.
  }
}

export function getDefaultEvidenceTableV2() {
  return cachedV2Table !== undefined ? cachedV2Table : null;
}

/** テストや非同期ブートストラップから v2 テーブルを明示登録／解除するためのフック。 */
export function setDefaultEvidenceTableV2(tableOrNull) {
  if (tableOrNull == null) {
    cachedV2Table = null;
    return null;
  }
  const loaded = tableOrNull && tableOrNull.lrTable && tableOrNull.familyLogCaps
    ? tableOrNull
    : loadEvidenceTableV2(tableOrNull);
  cachedV2Table = loaded;
  return loaded;
}

function resolveEffectiveEvidenceTable(opts) {
  if (!opts || opts.evidenceTable === undefined) {
    return getDefaultEvidenceTableV2();
  }
  if (opts.evidenceTable === null || opts.evidenceTable === false) {
    return null;
  }
  return opts.evidenceTable;
}

/**
 * 測定（confidence replay / oracle harness）と production が同じ prior 計算を
 * 共有するための唯一の export。
 */
export function narrowedPriorCount(candidates, universe) {
  const list = Array.isArray(candidates) ? candidates : [];
  if (!list.length) return Math.max(1, universe || 1);
  /*
   * 名前がまるごと一致した枠があるなら、事前オッズはその数で据え置く。
   * 候補集合の後ろに bounded な recall lane（語並び・語彙の一致）が足されても、
   * 完全一致クエリの確率を不当に下げないため。
   */
  const exact = list.filter((c) => c && c.askedByName);
  if (exact.length) return exact.length;
  const primary = list.filter((c) => c && !c.recallLane);
  const literal = primary.filter((c) => c.askedBySequence || c.askedByWords);
  if (literal.length && literal.length === primary.length) return literal.length;
  const named = primary.filter((c) => !(c.source === 'cxx' && c.anonymous));
  if (named.length && named.length < primary.length) {
    return Math.max(1, (universe || list.length) - (primary.length - named.length));
  }
  return Math.max(1, universe || list.length);
}

/**
 * 完全一致の枠（askedByName）を recall lane より先に並べる唯一の比較子。
 * recall lane が無い通常時は fusion.logOdds / rawLogOdds 降順、cxx タイブレーク。
 */
export function byRecallLane(a, b) {
  return ((a.recallLane ? 1 : 0) - (b.recallLane ? 1 : 0))
    || (b.fusion.logOdds - a.fusion.logOdds)
    || ((b.fusion.rawLogOdds ?? b.fusion.logOdds) - (a.fusion.rawLogOdds ?? a.fusion.logOdds))
    || ((b.askedBySpelling ? 1 : 0) - (a.askedBySpelling ? 1 : 0))
    || ((b.askedByIvarSpelling ? 1 : 0) - (a.askedByIvarSpelling ? 1 : 0))
    || (a.source === 'cxx' || b.source === 'cxx'
      ? Number(a.source === 'cxx') - Number(b.source === 'cxx') || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
      : 0);
}

/** field と function の verdict のうち強い方を返す唯一の定義。 */
export function bestVerdict(field, fn) {
  const a = field ? field.verdict : VERDICT.NONE;
  const b = fn ? fn.verdict : VERDICT.NONE;
  return verdictRank(a) >= verdictRank(b) ? a : b;
}

function isCancellationError(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.reason === 'per-function-budget-exceeded' || err.message === 'per-function-budget-exceeded') {
    return false;
  }
  return err.name === 'AbortError'
    || err.code === 'ABORT_ERR'
    || err.code === 'pinpoint-analysis-aborted'
    || err.type === 'cancelled'
    || err.reason === 'cancelled';
}

function isBudgetExhausted(o, deepIndex = -1) {
  if (o.autoWasm) return !autoVerificationAllowed(o.budget, false, deepIndex, o.maxDeepChecks);
  if (deepIndex >= 0) {
    const cap = Number.isSafeInteger(o.maxDeepChecks) && o.maxDeepChecks >= 0
      ? o.maxDeepChecks : DEFAULT_MAX_DEEP_CHECKS;
    if (deepIndex >= cap) return true;
  }
  const budget = o.budget;
  if (!budget || budget.left == null) return false;
  return !(budget.left > 0);
}

function chargeBudget(o) {
  if (o.autoWasm) { autoVerificationAllowed(o.budget, true); return; }
  if (o.budget && o.budget.left != null) o.budget.left -= 1;
}

function stripHeavyIrRefs(item) {
  if (!item || typeof item !== 'object') return item;
  const out = {};
  for (const [k, v] of Object.entries(item)) {
    if (k === 'insn' || k === 'ir' || k === 'block' || k === 'model') continue;
    out[k] = v;
  }
  return out;
}

function readAccessGroup(groups, offset, size) {
  if (!groups || offset == null) return null;
  const offKey = offset.toString();
  const wanted = Number(size) || 0;
  const compKey = wanted > 0 ? `${offKey}:${wanted}` : offKey;
  const hasKey = (k) => (groups.has ? groups.has(k) : Object.hasOwn(groups, k));
  const getKey = (k) => (groups.get ? groups.get(k) : groups[k]);
  if (hasKey(compKey)) {
    const hit = getKey(compKey);
    return Array.isArray(hit) ? hit : null;
  }
  if (compKey !== offKey && hasKey(offKey)) {
    const hit = getKey(offKey);
    if (!Array.isArray(hit)) return null;
    if (wanted <= 0) return hit;
    return hit.filter((site) => site?.size == null || site.size === wanted || (wanted > 8 && site.size === 8));
  }
  return null;
}

async function collectChangeSites(top, o, fields) {
  const req = [{ offset: top.offset, size: top.size || 0 }];
  const res = o.signal ? await o.scanAccess(req, { signal: o.signal }) : await o.scanAccess(req);
  const list = readAccessGroup(res, top.offset, top.size || 0) || [];
  return (o.autoWasm ? o.autoEvidence.location.groupSites : groupSites)(list, o.program, fields, top.className);
}

/**
 * 候補の NAME 系統（名前証拠）の適用済み対数オッズ合計を返す。
 * 特定フィールド名・接頭辞の分岐は一切行わない。
 */
export function nameEvidenceLogOdds(candidate) {
  const fusion = candidate?.fusion;
  if (!fusion) return 0;
  if (fusion.byFamily && typeof fusion.byFamily[FAMILY.NAME] === 'number' && Number.isFinite(fusion.byFamily[FAMILY.NAME])) {
    return fusion.byFamily[FAMILY.NAME];
  }
  if (!Array.isArray(fusion.items)) return 0;
  let sum = 0;
  for (const it of fusion.items) {
    if (it && it.family === FAMILY.NAME && typeof it.applied === 'number' && Number.isFinite(it.applied)) {
      sum += it.applied;
    }
  }
  return sum;
}

function isCandidateVerified(candidate) {
  if (!candidate) return false;
  if (candidate.verified === true) return true;
  const fv = candidate.fusion?.verified;
  return fv === true || (typeof fv === 'number' && fv > 0);
}

/**
 * D12 前提条件: 名前の証拠が top 以上の候補が未検証のまま残っているか。
 */
export function hasUnverifiedNameRival(ranked) {
  if (!Array.isArray(ranked) || ranked.length < 2) return false;
  const top = ranked[0];
  if (!top || !top.fusion) return false;
  const topName = nameEvidenceLogOdds(top);
  if (!(topName > 0)) return false;
  const eps = 1e-9;
  for (let i = 1; i < ranked.length; i++) {
    const c = ranked[i];
    if (!c || !c.fusion) continue;
    if (isCandidateVerified(c)) continue;
    if (nameEvidenceLogOdds(c) + eps >= topName) return true;
  }
  return false;
}

/**
 * 未検証候補 c が検証（VERIFIED 系統の上限到達 + UNVERIFIED_CEIL 解放）で
 * 到達し得る対数オッズの保守的上界を計算する（§3.5 停止規則の核）。
 */
export function upperBoundLogOdds(candidate, opts = {}) {
  const fusion = candidate?.fusion;
  if (!fusion || typeof fusion.logOdds !== 'number' || !Number.isFinite(fusion.logOdds)) {
    return -Infinity;
  }
  const verifiedCap = Number.isFinite(opts.verifiedFamilyCap) && opts.verifiedFamilyCap > 1
    ? opts.verifiedFamilyCap
    : DEFAULT_VERIFIED_FAMILY_CAP;

  let idLogOdds = 0;
  if (Array.isArray(fusion.items)) {
    for (const it of fusion.items) {
      if (it && it.id && typeof it.applied === 'number' && it.applied > 0) {
        idLogOdds += it.applied;
      }
    }
  }
  const scale = 0.2 + 0.8 * Math.max(0, Math.min(1, idLogOdds / Math.LN10));
  const usedVerified = Math.max(0, Number(fusion.byFamily?.[FAMILY.VERIFIED]) || 0);
  const maxVerifiedGain = scale * Math.max(0, Math.log(verifiedCap) - usedVerified);
  const rawLo = typeof fusion.rawLogOdds === 'number' && Number.isFinite(fusion.rawLogOdds)
    ? fusion.rawLogOdds
    : fusion.logOdds;
  const ceilRelease = isCandidateVerified(candidate)
    ? 0
    : Math.max(0, rawLo - UNVERIFIED_CEIL);

  return fusion.logOdds + maxVerifiedGain + ceilRelease;
}

function buildFuseOpts(priorCandidates, opts = {}) {
  const out = { candidates: priorCandidates };
  const table = resolveEffectiveEvidenceTable(opts);
  if (table) out.evidenceTable = table;
  if (opts.calibration !== undefined) out.calibration = opts.calibration;
  if (opts.absent != null) out.absent = opts.absent;
  return out;
}

/**
 * 候補リストに対して単一の prior で fuse → byRecallLane ソート → decide を行い、
 * D12（未検証ライバルによる confirmed 抑止）および予算切れメタデータを適用する。
 */
export function rankAndDecideFieldCandidates(candidates, universe, opts = {}) {
  const o = opts || {};
  const { fuse, decide, explain, stars } = o.autoWasm ? o.autoEvidence : manualEvidence;
  const maxCandidates = Number.isSafeInteger(o.maxCandidates) && o.maxCandidates > 0
    ? o.maxCandidates
    : MAX_CANDIDATES;
  const list = Array.isArray(candidates) ? candidates.slice() : [];
  if (!list.length) {
    const emptyDecision = decide([], {
      allowTrustedTwoGroup: o.allowTrustedTwoGroup !== false,
      ...(o.maxVerdict ? { maxVerdict: o.maxVerdict } : {}),
    });
    return {
      ...emptyDecision,
      candidates: [],
      priorCandidates: Math.max(1, universe || 1),
      priorStableAcrossVerification: true,
      hasUnverifiedNameRival: false,
      unverifiedContenderCount: 0,
    };
  }

  const priorCandidates = Number.isSafeInteger(o.priorCandidates) && o.priorCandidates > 0
    ? o.priorCandidates
    : o.autoWasm ? o.autoEvidence.fieldPrior(list, universe) : narrowedPriorCount(list, universe);
  const fuseOpts = buildFuseOpts(priorCandidates, o);

  if (o.autoWasm) o.autoEvidence.fuseBatch(list, fuseOpts);
  else for (const c of list) c.fusion = fuse(c.evidence || [], fuseOpts);
  if (o.autoWasm) o.autoEvidence.order(list, true);
  else list.sort(byRecallLane);
  const ranked = list.length > maxCandidates ? list.slice(0, maxCandidates) : list;

  if (o.autoWasm) return o.autoEvidence.fieldResult(ranked, priorCandidates, o);
  const unverifiedRival = o.hasUnverifiedNameRival !== undefined
    ? Boolean(o.hasUnverifiedNameRival)
    : hasUnverifiedNameRival(ranked);

  const decideOpts = {
    allowTrustedTwoGroup: o.allowTrustedTwoGroup !== false,
    hasUnverifiedNameRival: unverifiedRival,
    ...(o.maxVerdict ? { maxVerdict: o.maxVerdict } : {}),
  };
  // recallLane 降格は順位決定のみに使い、margin 計算では全候補中の最大 logOdds ライバルを必ず対抗馬とする。
  // これにより recallLane 側により高い logOdds の競合が存在する場合の偽 confirmed（margin 過大評価）を防ぐ。
  let decideList = ranked;
  if (ranked.length >= 2) {
    let bestRivalIdx = 1;
    let bestRivalLo = ranked[1]?.fusion?.logOdds ?? -Infinity;
    for (let i = 2; i < ranked.length; i++) {
      const lo = ranked[i]?.fusion?.logOdds ?? -Infinity;
      if (lo > bestRivalLo) {
        bestRivalLo = lo;
        bestRivalIdx = i;
      }
    }
    if (bestRivalIdx !== 1) {
      decideList = [ranked[0], ranked[bestRivalIdx]];
    }
  }
  const decision = decide(decideList, decideOpts);
  const missing = Array.isArray(decision.missing) ? decision.missing.slice() : [];
  let verdict = decision.verdict;

  if (unverifiedRival) {
    if (!missing.includes('unverified-rival')) missing.push('unverified-rival');
    if (verdict === VERDICT.CONFIRMED) {
      const p = decision.top?.fusion?.probability ?? 0;
      const canLikely = p >= LIKELY_P_FLOOR && decision.margin >= LIKELY_MARGIN_LN;
      verdict = canLikely ? VERDICT.LIKELY : VERDICT.AMBIGUOUS;
    }
  }

  const unverifiedContenderCount = Number.isSafeInteger(o.unverifiedContenderCount) && o.unverifiedContenderCount > 0
    ? o.unverifiedContenderCount
    : 0;
  let hasReachableUnverifiedContender = unverifiedContenderCount > 0;
  if (!hasReachableUnverifiedContender && o.budgetExhausted === true && ranked.length >= 2) {
    const topLo = decision.top?.fusion?.logOdds ?? -Infinity;
    for (let i = 1; i < ranked.length; i++) {
      const c = ranked[i];
      if (!c || isCandidateVerified(c)) continue;
      if (upperBoundLogOdds(c, o) > topLo - CONFIRM_MARGIN_LN) {
        hasReachableUnverifiedContender = true;
        break;
      }
    }
  }
  if (o.budgetExhausted === true && !missing.includes('verification-budget')) {
    missing.push('verification-budget');
  }
  if (hasReachableUnverifiedContender) {
    if (!missing.includes('unverified-contender')) missing.push('unverified-contender');
    if (verdict === VERDICT.CONFIRMED) {
      const pVal = decision.top?.fusion?.probability ?? 0;
      const canLikely = pVal >= LIKELY_P_FLOOR && decision.margin >= LIKELY_MARGIN_LN;
      verdict = canLikely ? VERDICT.LIKELY : VERDICT.AMBIGUOUS;
    }
  }

  if (decision.top && (decision.top.physicalOffsetKnown === false || decision.top.offset === null)) {
    if (!missing.includes('no-physical-offset')) missing.push('no-physical-offset');
    if (verdict === VERDICT.CONFIRMED) {
      const pVal = decision.top?.fusion?.probability ?? 0;
      const canLikely = pVal >= LIKELY_P_FLOOR && decision.margin >= LIKELY_MARGIN_LN;
      verdict = canLikely ? VERDICT.LIKELY : VERDICT.AMBIGUOUS;
    }
  }

  const top = decision.top || null;
  // Storage/access verification only proves what this class reads or writes;
  // it does not prove that a peripheral class owns the requested domain value.
  // Keep the candidate and its evidence to allow a scoped follow-up query.
  if (top?.context?.peripheralPurposeScope === true) {
    if (!missing.includes('scope-unverified')) missing.push('scope-unverified');
    if (verdictRank(verdict) > verdictRank(VERDICT.AMBIGUOUS)) verdict = VERDICT.AMBIGUOUS;
  }

  for (const c of ranked) {
    c.probability = c.fusion.probability;
    c.stars = stars(c.fusion, c === top ? verdict : null);
    c.why = explain(c.fusion);
  }

  return {
    verdict,
    top,
    runnerUp: decision.runnerUp || null,
    margin: decision.margin,
    marginRatio: decision.marginRatio,
    independentGroups: decision.independentGroups,
    missing,
    candidates: ranked,
    priorCandidates,
    priorStableAcrossVerification: true,
    hasUnverifiedNameRival: unverifiedRival,
    unverifiedContenderCount,
  };
}

function applyAccessorBatchSlot(slot, goal, opts, proof = null) {
  const c = slot?.candidate;
  if (!c) return false;
  if (!Array.isArray(c.evidence)) c.evidence = [];
  if (!Array.isArray(c.verifications)) c.verifications = [];
  let changed = false;

  const g = slot.getter;
  if (proof ? proof.getter : g && g.verified && g.getter) {
    const sel = c.accessors?.getter?.sel ?? null;
    const addr = c.accessors?.getter?.addr ?? null;
    c.verifications.push({ what: 'getter', sel, addr, result: g });
    c.verified = true;
    c.evidence.push(evidence('getter-verified', proof ? proof.getter : g.exclusive ? 1 : 0.75, {
      sel,
      addr,
      className: c.className,
      offset: c.offset,
      size: g.measuredSize,
      exclusive: !!g.exclusive,
      via: g.via || 'direct',
    }));
    if (proof) {
      if (proof.storage) {
        const detail = { size: g.measuredSize, measured: true,
          ...(proof.storage === 'storage-consistent' ? { pointerBytes: proof.pointerBytes } : {}) };
        c.evidence[proof.index] = evidence(proof.storage, 1, detail);
      }
    } else if (g.measuredSize && c.field) {
      upgradeMeasuredStorageEvidence(c.evidence, c.field, g.measuredSize, goal, {
        pointerBytes: opts.pointerBytes,
        legacySizeFits: opts.legacySizeFits === true,
      });
    }
    changed = true;
  }

  const s = slot.setter;
  if (proof ? proof.setter : s && s.verified && s.setter) {
    const sel = c.accessors?.setter?.sel ?? null;
    const addr = c.accessors?.setter?.addr ?? null;
    c.verifications.push({ what: 'setter', sel, addr, result: s });
    c.verified = true;
    c.evidence.push(evidence('setter-verified', proof ? proof.setter : s.fromArgument ? 1 : 0.7, {
      sel,
      addr,
      className: c.className,
      offset: c.offset,
      fromArgument: !!s.fromArgument,
      via: s.via || 'direct',
    }));
    changed = true;
  }

  return proof ? proof.changed : changed;
}

function methodsOfClass(fields, cls, className) {
  if (cls && Array.isArray(cls.methods) && cls.methods.length) return cls.methods;
  const info = fields && typeof fields.classInfo === 'function' ? fields.classInfo(className) : null;
  return info && Array.isArray(info.methods) ? info.methods : [];
}

/**
 * 既定のクラスメソッド deep 走査（o.analyze 経由）。
 * アクセサ検証の JS 再実装は行わず、クラスメソッドが該当オフセットを触るかのみを検証する。
 */
function makeDefaultDeepVerifier(o, fields) {
  if (typeof o.analyze !== 'function') return null;
  const program = o.program;
  const endOf = (addr) => {
    const r = program && typeof program.functionRange === 'function' ? program.functionRange(addr) : null;
    return r ? r.end : null;
  };
  return async (c, { goal }) => {
    if (!c || c.offset == null) return;
    const offset = BigInt(c.offset);
    const rawMethods = c.context?.info?.info?.methods || methodsOfClass(fields, c.cls, c.className);
    let pick;
    if (o.autoWasm) {
      pick = autoPickMethods(rawMethods || [], c.accessors, goal);
    } else {
      const analyzedAccessors = new Set();
      if (c.accessors?.getter?.addr != null) analyzedAccessors.add(c.accessors.getter.addr.toString());
      if (c.accessors?.setter?.addr != null) analyzedAccessors.add(c.accessors.setter.addr.toString());
      const methods = (rawMethods || []).filter((m) => m && m.addr != null && !analyzedAccessors.has(m.addr.toString()));
      pick = pickMethodsToRead(methods, goal, 3);
    }
    for (const m of pick) {
      if (m.addr == null || isBudgetExhausted(o)) continue;
      if (typeof o.isCancelled === 'function' && o.isCancelled()) break;
      chargeBudget(o);
      const model = await o.analyze(m.addr, endOf(m.addr));
      if (o.isCancelled?.()) break;
      if (!model) continue;
      const use = o.autoWasm ? autoDeepProof(model, m.addr, offset)
        : verifyFunctionHandlesField(model, offset, { maxHeavyIrInsns: 120 });
      if (!use || !use.touches) continue;
      c.verified = true;
      if (!Array.isArray(c.sites)) c.sites = [];
      c.sites.push({
        addr: m.addr,
        sel: m.sel,
        className: c.className,
        loads: use.use.loads,
        stores: use.use.stores,
        rmw: (use.use.rmw || []).slice(0, 2).map(stripHeavyIrRefs),
        compares: (use.use.compares || []).slice(0, 3),
      });
      c.evidence.push(evidence('access-verified', o.autoWasm ? Number(use.touches) : 1, {
        sel: m.sel,
        addr: m.addr,
        className: c.className,
        loads: use.use.loads,
        stores: use.use.stores,
      }));
      if (use.rmw) {
        c.rmwFound = true;
        c.evidence.push(evidence('rmw-verified', o.autoWasm ? Number(use.rmw) : 1, {
          sel: m.sel,
          addr: m.addr,
          address: use.use.rmw[0] ? use.use.rmw[0].store.address : null,
        }));
      }
      if (use.guard) {
        c.evidence.push(evidence('guard-verified', o.autoWasm ? Number(use.guard) : 0.8, {
          sel: m.sel,
          addr: m.addr,
          value: use.use.compares[0] ? use.use.compares[0].value : null,
        }));
      }
    }
  };
}

/**
 * 停止規則に基づき、未検証候補の中から「top と 2 位の順位・判定を覆し得る候補」
 * および「D12 の名前ライバル候補」を優先度順に抽出する。
 */
function selectDeepContenders(ranked, deepChecked, opts) {
  if (!Array.isArray(ranked) || !ranked.length) return [];
  const top = ranked[0];
  if (!top || !top.fusion) return [];
  const topLo = top.fusion.logOdds;
  const topName = nameEvidenceLogOdds(top);
  const eps = 1e-9;

  const contenders = [];
  if (!isCandidateVerified(top) && !deepChecked.has(top.key)
    && top.offset !== null && top.physicalOffsetKnown !== false) {
    contenders.push({ candidate: top, priority: 0, upper: upperBoundLogOdds(top, opts) });
  }

  for (let i = 1; i < ranked.length; i++) {
    const c = ranked[i];
    if (!c || !c.fusion) continue;
    if (isCandidateVerified(c) || deepChecked.has(c.key)) continue;
    if (c.offset === null || c.physicalOffsetKnown === false) continue;

    const upper = upperBoundLogOdds(c, opts);
    const isNameRival = topName > 0 && (nameEvidenceLogOdds(c) + eps >= topName);
    const canOverturnOrThreatenMargin = upper > topLo - CONFIRM_MARGIN_LN;

    if (isNameRival) {
      contenders.push({ candidate: c, priority: 1, upper });
    } else if (canOverturnOrThreatenMargin) {
      contenders.push({ candidate: c, priority: 2, upper });
    }
  }

  contenders.sort((a, b) => (a.priority - b.priority) || (b.upper - a.upper));
  return contenders;
}

/**
 * §3.5 停止規則つき 2 段階検証ループ:
 *   - フェーズ A: 全候補（上限 400、recallLane / C++ 含む）の安いアクセサ証明を
 *     verify-adapter.js で 1 回バッチ実行（WASM 不在時は fail-closed）。
 *   - フェーズ B: deep 走査は「未検証候補の最良ケースで top と 2 位が覆り得る」
 *     または D12 の名前ライバルが残っている間だけ継続。予算切れは
 *     budgetExhausted: true と unverifiedContenderCount を返す。
 */
export async function runStoppingRuleVerification(candidates, opts = {}) {
  return verifyRankedFields(candidates, opts, false);
}

// REG-PIN-DRAFT-EXTENSION (pinpoint-precision-tempo.test.mjs):
// formatDisplayValue() on a field made structuredClone skip both hooks.
// Copy data once per graph, retaining functions and branded instances.
function verificationDrafts(candidates, diagnostics) {
  const seen = new Map();
  function copyBuffer(source) {
    if (seen.has(source)) return seen.get(source);
    const buffer = new ArrayBuffer(source.byteLength);
    new Uint8Array(buffer).set(new Uint8Array(source, 0, buffer.byteLength));
    seen.set(source, buffer);
    return buffer;
  }
  function copy(value) {
    if (value === null || typeof value !== 'object') return value;
    if (seen.has(value)) return seen.get(value);
    try {
      // REG-PIN-DRAFT-BUFFER (pinpoint-precision-tempo.test.mjs):
      // a 20 ms hook writing 8 to a shared view under a 10 ms budget
      // must leave the original byte at 4. Rebuild overlapping views
      // over a single private copy of the entire backing store.
      if (ArrayBuffer.isView(value)) {
        const View = Object.getPrototypeOf(value).constructor;
        const length = value.byteLength / (View.BYTES_PER_ELEMENT || 1);
        const view = new View(copyBuffer(value.buffer), value.byteOffset, length);
        seen.set(value, view);
        return view;
      }
      // REG-PIN-DRAFT-BUFFER: a foreign realm's SharedArrayBuffer
      // fails instanceof. Its raw reference must match the cloned view.
      const proto = Object.getPrototypeOf(value);
      const array = Array.isArray(value);
      const plain = proto === null || proto === Object.prototype;
      const tag = plain || array ? null : Object.prototype.toString.call(value);
      if (tag === '[object ArrayBuffer]' || tag === '[object SharedArrayBuffer]') return copyBuffer(value);
      if (tag === '[object Map]') {
        const map = new Map();
        seen.set(value, map);
        for (const [key, item] of value) map.set(copy(key), copy(item));
        return map;
      }
      if (tag === '[object Set]') {
        const set = new Set();
        seen.set(value, set);
        for (const item of value) set.add(copy(item));
        return set;
      }
      // REG-PIN-DRAFT-METADATA: changes to field.offset (+0x10 to
      // +0x44) and type.bytes (4 to 8) must stay inside the draft,
      // including aliases through the class and context.
      if (!array && !plain && Object.getPrototypeOf(proto) !== null) return value;
      const out = array ? new Array(value.length) : Object.create(proto);
      seen.set(value, out);
      for (const key of Reflect.ownKeys(value)) {
        if (array && key === 'length') continue;
        const desc = Object.getOwnPropertyDescriptor(value, key);
        if (!desc) continue;
        if ('value' in desc) {
          desc.value = copy(desc.value);
          desc.writable = true;
        }
        Object.defineProperty(out, key, desc);
      }
      return out;
    } catch (error) {
      // REG-PIN-DRAFT-EXTENSION: a proxy refusing ownKeys must not
      // prevent copying its siblings or dispatching the verifier.
      diagnostics.push({ phase: 'verify-metadata', message: String(error?.message || error) });
      seen.set(value, value);
      return value;
    }
  }

  // REG-PIN-ISOLATION (pinpoint-precision-tempo.test.mjs): changing
  // evidence[0].code at 20 ms must leave a 10 ms result untouched.
  // Seed the graph before copying details to preserve cycles, factory
  // provenance and explicit vs table likelihoods on every alias.
  const details = new Map();
  for (const candidate of candidates) {
    const items = (candidate.evidence || []).filter(item => item?.code);
    const { rows } = automaticEvidenceInputs(items, {});
    for (const [i, row] of rows.entries()) {
      if (seen.has(items[i])) continue;
      const record = row.staticFactory
        ? evidence(row.code, row.strength, null, row.explicitLr ? row.lr : undefined)
        : adapterEvidence(row.code, row.strength, null, row.lr);
      seen.set(items[i], record);
      details.set(record, row.detail);
    }
  }
  for (const [record, detail] of details) record.detail = copy(detail);
  const drafts = candidates.map(candidate => {
    const draft = copy(candidate);
    draft.sites ??= [];
    draft.verifications ??= [];
    draft.evidence ??= [];
    return draft;
  });
  return { drafts, copy };
}

// Only the private handoff from rankFields has already been scored, sorted
// and capped. Direct callers may supply arbitrary order and missing scores.
async function verifyRankedFields(candidates, opts, ordered) {
  const o = opts || {};
  const { fuse } = o.autoWasm ? o.autoEvidence : manualEvidence;
  const ranked = ordered && candidates.length <= MAX_CANDIDATES ? candidates
    : Array.isArray(candidates) ? candidates.slice(0, MAX_CANDIDATES) : [];
  const priorCandidates = Number.isSafeInteger(o.priorCandidates) && o.priorCandidates > 0
    ? o.priorCandidates
    : o.autoWasm ? o.autoEvidence.fieldPrior(ranked, o.universe) : narrowedPriorCount(ranked, o.universe);
  const fuseOpts = buildFuseOpts(priorCandidates, o);
  const isCancelled = () => !!(o.signal?.aborted || o.verifyCtx?.signal?.aborted ||
    o.isCancelled?.() || o.verifyCtx?.isCancelled?.());
  const onProgress = typeof o.onProgress === 'function' ? o.onProgress : () => {};
  const budget = o.budget || null;

  let checked = 0;
  let aborted = false;
  let budgetExhausted = false;
  const diagnostics = [];
  let batchResult = null;

  if (!ordered) {
    if (o.autoWasm) {
      o.autoEvidence.fuseBatch(ranked.filter(c => !c.fusion), fuseOpts);
      o.autoEvidence.order(ranked, true);
    } else {
      for (const c of ranked) if (!c.fusion) c.fusion = fuse(c.evidence || [], fuseOpts);
      ranked.sort(byRecallLane);
    }
  }

  // ── フェーズ A: 全候補（recallLane / C++ 含む）の安いアクセサ証明を WASM バッチ 1 回で実行 ──
  const hasAccessorInput = ranked.some((c) => c && (c.accessors?.getter || c.accessors?.setter));
  if (!isCancelled() && !isBudgetExhausted(o) && o.skipAccessorBatch !== true && hasAccessorInput) {
    const batchFn = typeof o.verifyAccessorsBatch === 'function'
      ? o.verifyAccessorsBatch
      : verifyFieldAccessesBatch;
    try {
      // REG-PIN-TOTAL: an accessor-specific context must still observe
      // the stage deadline (tests/pinpoint-architecture-contracts.test.mjs).
      const baseCtx = o.verifyCtx ? {
        ...o.verifyCtx,
        ...(o.autoWasm ? { autoWasm: true } : {}),
        // runStage composes the parent, context and total watchdog.
        signal: o.signal ?? o.verifyCtx.signal,
        isCancelled,
      } : o;
      const rawAnalyze = typeof baseCtx?.analyze === 'function' ? baseCtx.analyze : null;
      const batchCtx = (rawAnalyze && budget && budget.left != null)
        ? {
          ...baseCtx,
          analyze: async (addr, ...rest) => {
            if (isBudgetExhausted(o)) {
              budgetExhausted = true;
              return null;
            }
            chargeBudget(o);
            return rawAnalyze(addr, ...rest);
          },
        }
        : baseCtx;
      // REG-PIN-ISOLATION: a late accessor must not confirm the live
      // field. Keep the draft-to-candidate mapping even if the hook sorts.
      const drafts = batchFn === verifyFieldAccessesBatch ? null
        : new Map(verificationDrafts(ranked, diagnostics).drafts.map((draft, i) => [draft, ranked[i]]));
      const verified = isCancelled() ? null : await batchFn(drafts ? [...drafts.keys()] : ranked, batchCtx);
      // REG-PIN-PUBLISH (pinpoint-precision-tempo.test.mjs): a getter
      // returned at 20 ms for a 10 ms budget cannot confirm or count.
      if (isCancelled()) aborted = true;
      else if (!drafts) batchResult = verified;
      else {
        // REG-PIN-ISOLATION: a hook retaining its draft or getter must
        // not change published proofs at 20 ms after a timely return.
        const { drafts: updates, copy } = verificationDrafts([...drafts.keys()], diagnostics);
        const slots = verified?.byCandidate?.map(slot =>
          ({ ...copy(slot), candidate: drafts.get(slot.candidate) ?? slot.candidate }));
        if (isCancelled()) aborted = true;
        else {
          for (const [i, update] of updates.entries()) Object.assign(ranked[i], update);
          batchResult = slots ? { ...verified, byCandidate: slots } : verified;
        }
      }
      if (batchResult && !batchResult.failClosed && Array.isArray(batchResult.byCandidate)) {
        const dirty = [];
        const slots = batchResult.byCandidate;
        const proofs = o.autoWasm ? autoSlotProofs(slots, o.goal, o) : null;
        for (const [i,slot] of slots.entries()) {
          if (applyAccessorBatchSlot(slot, o.goal, o, proofs?.[i])) {
            dirty.push(slot.candidate);
          }
          if (slot.getter || slot.setter) checked++;
        }
        if (dirty.length) {
          if (o.autoWasm) o.autoEvidence.fuseBatch(dirty, fuseOpts);
          else for (const c of dirty) c.fusion = fuse(c.evidence || [], fuseOpts);
          if (o.autoWasm) o.autoEvidence.order(ranked, true);
          else ranked.sort(byRecallLane);
        }
      }
    } catch (err) {
      if (err?.code === 'AUTO_WASM_REQUIRED') throw err;
      if (isCancellationError(err)) {
        aborted = true;
        diagnostics.push({ phase: 'verify-accessor-batch', cancelled: true, message: String(err?.message || err) });
      } else {
        diagnostics.push({ phase: 'verify-accessor-batch', message: String(err?.message || err) });
      }
    }
  } else if (isBudgetExhausted(o)) {
    budgetExhausted = true;
  }

  // ── フェーズ B: 停止規則つき deep 検証ループ（覆り得る候補・D12 ライバルのみ継続） ──
  const customDeep = typeof o.verifyDeepCandidate === 'function' ? o.verifyDeepCandidate
    : typeof o.verifyCandidate === 'function' ? o.verifyCandidate : null;
  const deepFn = customDeep ?? makeDefaultDeepVerifier(o, o.fields);
  const plan = o.autoWasm ? o.autoEvidence.contenders : selectDeepContenders;
  const deepChecked = new Set();
  let deepChecks = 0;

  if (deepFn && !aborted) {
    while (!aborted) {
      const contenders = plan(ranked, deepChecked, o);
      if (!contenders.length) break;

      if (isCancelled()) {
        aborted = true;
        break;
      }
      if (isBudgetExhausted(o, deepChecks)) {
        budgetExhausted = true;
        break;
      }

      const next = contenders[0].candidate;
      onProgress({ phase: 'verify', done: checked, all: checked + contenders.length });

      const beforeLen = Array.isArray(next.evidence) ? next.evidence.length : 0;
      let dispatched = false;
      try {
        // REG-PIN-PUBLISH / REG-PIN-ISOLATION: changing the first code
        // at 20 ms, even through a retained draft, must not invalidate
        // a 10 ms result. The built-in only appends and retains nothing.
        const draft = customDeep ? verificationDrafts([next], diagnostics).drafts[0]
          : { ...next, evidence: [...(next.evidence || [])],
            sites: [...(next.sites || [])], verifications: [...(next.verifications || [])] };
        if (isCancelled()) { aborted = true; break; }
        // REG-PIN-CHECK-DISPATCH (pinpoint-precision-tempo.test.mjs):
        // a mutated evidence code rejected before dispatch consumes
        // zero checks and leaves the candidate unverified.
        const context = { deep: true, goal: o.goal, rank: ranked.indexOf(next), signal: o.signal };
        chargeBudget(o);
        deepChecks++;
        dispatched = true;
        await deepFn(draft, context);
        if (isCancelled()) { aborted = true; break; }
        const update = customDeep ? verificationDrafts([draft], diagnostics).drafts[0] : draft;
        if (isCancelled()) { aborted = true; break; }
        Object.assign(next, update);
      } catch (err) {
        if (err?.code === 'AUTO_WASM_REQUIRED') throw err;
        if (isCancellationError(err)) {
          aborted = true;
          diagnostics.push({ phase: 'verify-field-deep', key: next.key, cancelled: true, message: String(err?.message || err) });
          break;
        }
        if (isCancelled()) { aborted = true; break; }
        diagnostics.push({ phase: 'verify-field-deep', key: next.key, message: String(err?.message || err) });
        if (!dispatched) break;
      }
      deepChecked.add(next.key);
      checked++;

      const afterLen = Array.isArray(next.evidence) ? next.evidence.length : 0;
      if (afterLen !== beforeLen || next.verified) {
        next.fusion = fuse(next.evidence || [], fuseOpts);
        if (o.autoWasm) o.autoEvidence.order(ranked, true);
        else ranked.sort(byRecallLane);
      }
    }
  }

  const remainingContenders = plan(ranked, deepChecked, o);
  const unverifiedContenderCount = remainingContenders.length;
  if (budgetExhausted && unverifiedContenderCount === 0) {
    budgetExhausted = false;
  }

  return {
    ranked,
    checked,
    diagnostics,
    aborted,
    budgetExhausted,
    unverifiedContenderCount,
    batchResult,
  };
}

/**
 * 候補生成（L1）→ 証拠組み立て（L2）→ 単一 prior & 停止規則検証（L3）→
 * 変更箇所収集 → 判定（D12 含む）を 1 回で完結させる唯一のフィールド Pinpoint コア。
 */
export async function runFieldPinpointCore(opts = {}) {
  const o = opts || {};
  if (o.evidenceTable === undefined) { await ensureDefaultEvidenceTableV2(); }
  const goal = o.goal;
  const onProgress = typeof o.onProgress === 'function' ? o.onProgress : () => {};
  const isCancelled = () => Boolean(o.signal?.aborted || (typeof o.isCancelled === 'function' && o.isCancelled()));

  const empty = {
    goal,
    kind: 'field',
    verdict: VERDICT.NONE,
    top: null,
    runnerUp: null,
    margin: 0,
    marginRatio: 1,
    candidates: [],
    universe: 0,
    missing: ['no-class-table'],
    checked: 0,
    changeSites: [],
    priorCandidates: 1,
    priorStableAcrossVerification: true,
    hasUnverifiedNameRival: false,
    unverifiedContenderCount: 0,
  };

  onProgress({ phase: 'collect', done: 0, all: 1 });
  const collected = collectFieldCandidates(goal, o);
  if (!goal || !collected.fields || !collected.fields.classCount) {
    return empty;
  }
  if (!collected.raw.length) {
    return { ...empty, universe: collected.universe, missing: ['no-match'] };
  }

  // v2 テーブルが有効なときは v2 証拠コード（storage-consistent / exact-spelling / exact-normalized）を既定にし、
  // v2 テーブル未生成時は既存テスト契約（size-fits / field-name-asked）との後方互換を保つ（明示オプション優先）
  const effectiveTable = resolveEffectiveEvidenceTable(o);
  const useLegacySizeFits = o.legacySizeFits !== undefined ? o.legacySizeFits === true : !effectiveTable;
  const useMapExactTierToAsked = o.mapExactTierToAsked !== undefined ? o.mapExactTierToAsked === true : !effectiveTable;

  // L2: 型クラス中立・言語中立の証拠構築
  const evidenceOptions = {
      pointerBytes: o.pointerBytes,
      legacySizeFits: useLegacySizeFits,
      legacyAccessVerified: o.legacyAccessVerified === true,
      mapExactTierToAsked: useMapExactTierToAsked,
  };
  function materialize(r, builtEv) {
    return {
      kind: 'field',
      key: r.key,
      source: r.source,
      className: r.cls.name,
      offset: r.iv.offset,
      physicalOffsetKnown: r.iv.physicalOffsetKnown !== undefined
        ? Boolean(r.iv.physicalOffsetKnown)
        : (Number.isSafeInteger(r.iv.offset) && r.iv.offset >= 0),
      size: r.iv.size,
      type: r.iv.type,
      plain: r.plain,
      role: r.role,
      classIdentity: r.cls.classIdentity ?? null,
      provenance: r.iv.provenance ?? null,
      memberName: r.source === 'cxx' ? (r.iv.anonymous ? null : (r.iv.memberName ?? r.iv.name ?? null)) : (r.iv.memberName ?? null),
      field: r.iv,
      cls: r.cls,
      context: r.ctx,
      accessors: builtEv.accessors,
      askedByName: builtEv.askedByName,
      askedBySpelling: builtEv.exactTier === 'spelling',
      askedByIvarSpelling: r.nameHit?.exactTier === 'spelling',
      askedBySequence: builtEv.askedBySequence,
      askedByWords: builtEv.askedByWords,
      askedByPlural: !!builtEv.askedByPlural,
      askedByPluralSequence: !!builtEv.askedByPluralSequence,
      exactTier: builtEv.exactTier,
      typeClass: builtEv.typeClass,
      anonymous: !!r.iv.anonymous,
      recallLane: false,
      verified: o.autoWasm ? builtEv.verified : builtEv.evidence.some((/** @type {any} */ e) => e && (e.code === 'access-proven' || e.code === 'access-verified')),
      evidence: builtEv.evidence,
      verifications: [],
      sites: Array.isArray(r.iv.sites) ? r.iv.sites.slice() : [],
    };
  }

  const decisionOptions = {
    autoWasm: o.autoWasm, autoEvidence: o.autoEvidence,
    allowTrustedTwoGroup: o.allowTrustedTwoGroup !== false,
    calibration: o.calibration, evidenceTable: o.evidenceTable, maxCandidates: o.maxCandidates,
  };
  let initial;
  if (o.autoWasm && goal.isPreset) {
    // Automatic presets have no free-query rescue lane. Use the whole
    // universe for the prior, then project only the native shortlist.
    const prior = o.autoEvidence.fieldPrior(collected.raw, collected.universe, true);
    const limit = Number.isSafeInteger(o.maxCandidates) && o.maxCandidates > 0
      ? o.maxCandidates : MAX_CANDIDATES;
    const selected = o.autoEvidence.rankFields(collected.raw, goal, evidenceOptions,
      buildFuseOpts(prior, decisionOptions), limit);
    const candidates = selected.map(({row, builtEv, fusion}) => {
      const c = materialize(row, builtEv);
      return Object.assign(c, {fusion});
    });
    initial = o.autoEvidence.fieldResult(candidates, prior, decisionOptions);
  } else {
    const evidenceRows = o.autoWasm ? o.autoEvidence.fieldEvidence(collected.raw, goal, evidenceOptions)
      : collected.raw.map(r => buildFieldEvidence(r, goal, evidenceOptions));
    const built = collected.raw.map((r, i) => materialize(r, evidenceRows[i]));
    const narrowed = narrowFieldCandidates(built, collected.universe, {
      maxLexicalRescue: o.maxLexicalRescue, autoWasm: o.autoWasm, autoEvidence: o.autoEvidence,
    });
    initial = rankAndDecideFieldCandidates(narrowed.candidates, collected.universe, decisionOptions);
  }

  // §3.5 停止規則つき検証ループ（フェーズ A: WASM バッチ + フェーズ B: 上界 deep 走査）
  const verification = await verifyRankedFields(initial.candidates, {
    ...o,
    goal,
    fields: collected.fields,
    universe: collected.universe,
    priorCandidates: initial.priorCandidates,
    legacySizeFits: useLegacySizeFits,
    isCancelled,
    onProgress,
  }, !!o.autoWasm);

  // 最終判定（同一 prior、D12 未検証ライバル抑止 + 予算切れメタデータ）
  const finalOptions = {
    ...decisionOptions, priorCandidates: initial.priorCandidates,
    budgetExhausted: verification.budgetExhausted,
    unverifiedContenderCount: verification.unverifiedContenderCount,
  };
  // REG-VERIFY-REUSE. The built-in verifier re-scores and reorders each
  // dirty candidate. A custom verifier can mutate arbitrary candidates,
  // and calibration or default tables can change across an await.
  const reusable = o.autoWasm && !verification.aborted && !verification.diagnostics.length &&
    !o.verifyAccessorsBatch && !o.verifyDeepCandidate && !o.verifyCandidate &&
    o.absent == null && o.calibration === undefined &&
    (!effectiveTable || isValidatedEvidenceTableV2(effectiveTable)) &&
    resolveEffectiveEvidenceTable(o) === effectiveTable;
  const finalDecision = reusable
    ? o.autoEvidence.fieldResult(verification.ranked, initial.priorCandidates, finalOptions)
    : rankAndDecideFieldCandidates(verification.ranked, collected.universe, finalOptions);

  // 変更箇所収集（legacy の Step 5 契約を保持）
  let changeSites = [];
  const top = finalDecision.top;
  if (top && top.source !== 'cxx' && top.offset != null && typeof o.scanAccess === 'function' && !isCancelled()) {
    try {
      changeSites = await collectChangeSites(top, o, collected.fields);
    } catch (err) {
      if (err?.code === 'AUTO_WASM_REQUIRED') throw err;
      changeSites = [];
    }
  } else if (top) {
    changeSites = top.changeSites || top.sites || [];
  }

  const limit = Number.isSafeInteger(o.limit) && o.limit >= 0 ? o.limit : 12;
  return {
    goal,
    kind: 'field',
    verdict: finalDecision.verdict,
    top,
    runnerUp: finalDecision.runnerUp,
    margin: finalDecision.margin,
    marginRatio: finalDecision.marginRatio,
    missing: finalDecision.missing,
    candidates: finalDecision.candidates.slice(0, limit),
    universe: collected.universe,
    checked: verification.checked,
    changeSites,
    priorCandidates: finalDecision.priorCandidates,
    priorStableAcrossVerification: true,
    hasUnverifiedNameRival: finalDecision.hasUnverifiedNameRival,
    unverifiedContenderCount: finalDecision.unverifiedContenderCount,
    ...(verification.aborted ? { cancelled: true } : {}),
    ...(verification.diagnostics.length ? { diagnostics: verification.diagnostics } : {}),
  };
}
