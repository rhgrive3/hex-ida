// @ts-check
/*
 * Pinpoint 証拠組み立てモジュール（Lane L2: 型クラス中立・言語中立）。
 *
 * 責務:
 *   - フィールド宣言型の型クラス分類（classifyFieldTypeClass）
 *   - 型クラス中立の構造証拠 storage-consistent の静的生成と実測アップグレード（D1）
 *   - 全言語（C++ / ObjC / Swift）統一の access-proven 証拠生成（D7）
 *   - D11 の名前一致段（spelling / normalized）に対応したフィールド証拠の組み立て
 *
 * 非責務: 候補収集（L1）、prior/fuse/停止規則/decide（L3）、LR 数値定義（L4）、命令デコード（L5/L7）。
 */
import { evidence } from '../evidence.js';
import { matchField, typeFits, accessorKind } from '../goals.js';
import { isCxxMemberField } from '../analysis/cxx/member-index.js';

export const DEFAULT_POINTER_BYTES = 8;
export const STORAGE_CONSISTENT_STATIC_STRENGTH = 0.6;
export const STORAGE_CONSISTENT_MEASURED_STRENGTH = 1.0;

const POINTER_KINDS = new Set(['pointer', 'cstring', 'class', 'selector', 'block']);
const PRIMITIVE_KINDS = new Set(['int', 'uint', 'float', 'double', 'bool']);
const STRUCT_KINDS = new Set(['struct', 'union', 'array']);

function normalizePointerBytes(pointerBytes) {
  if (typeof pointerBytes === 'number' && Number.isSafeInteger(pointerBytes) && pointerBytes > 0) {
    return pointerBytes;
  }
  return DEFAULT_POINTER_BYTES;
}

function isLegacyPointerType(type) {
  if (!type || typeof type !== 'object') return false;
  return type.kind === 'object' || POINTER_KINDS.has(type.kind);
}

/**
 * フィールド（または型記述オブジェクト）を型クラスに分類する。
 *
 * @param {any|null|undefined} field
 * @returns {'primitive'|'pointer'|'objc-object'|'struct'|'unknown'}
 */
export function classifyFieldTypeClass(field) {
  const type = field && typeof field === 'object' && 'type' in field ? field.type : field;
  if (!type || typeof type !== 'object') return 'unknown';
  const kind = typeof type.kind === 'string' ? type.kind.toLowerCase() : '';
  if (kind === 'object') return 'objc-object';
  if (POINTER_KINDS.has(kind)) return 'pointer';
  if (PRIMITIVE_KINDS.has(kind)) return 'primitive';
  if (STRUCT_KINDS.has(kind)) return 'struct';
  return 'unknown';
}

/**
 * ストレージ幅がターゲットのポインタ幅以下の正整数かを判定する。
 * 型クラスで分岐しない。
 */
export function isConsistentStorageSize(size, pointerBytes = DEFAULT_POINTER_BYTES) {
  const maxBytes = normalizePointerBytes(pointerBytes);
  return typeof size === 'number' && Number.isSafeInteger(size) && size > 0 && size <= maxBytes;
}

/**
 * 型クラス中立の静的構造証拠（storage-consistent）を生成する（D1 修正）。
 *
 * 期待型が 'unknown' の場合、プリミティブ・ポインタ・ObjC オブジェクトのいずれにも
 * 同一コード・同一強度（0.6）で付与される（幅条件を満たさなければいずれにも付かない）。
 * P3 の純リファクタ比較用として opts.legacySizeFits === true を渡した場合のみ
 * 旧来の size-fits 互換動作を行う。
 *
 * @param {any} field
 * @param {any} goal
 * @param {any} [opts]
 * @returns {any}
 */
export function buildStorageConsistentEvidence(field, goal, opts = {}) {
  if (!field || typeof field !== 'object') return null;
  const pointerBytes = normalizePointerBytes(opts.pointerBytes);
  const size = field.size;
  if (!isConsistentStorageSize(size, pointerBytes)) return null;
  const fit = opts.fit !== undefined ? opts.fit : typeFits(goal, field.type);
  if (fit === 'conflict') return null;

  if (opts.legacySizeFits === true) {
    if (isLegacyPointerType(field.type)) return null;
    return evidence('size-fits', STORAGE_CONSISTENT_STATIC_STRENGTH, { size });
  }

  return evidence('storage-consistent', STORAGE_CONSISTENT_STATIC_STRENGTH, {
    size,
    measured: false,
    pointerBytes,
  });
}

/**
 * 実測幅が宣言幅と一致したときに構造証拠を measured: true（strength = 1.0）へ昇格する。
 * ポインタ（8 バイト等）にもプリミティブと完全に同一の規則を適用する（D1 修正）。
 *
 * @param {any[]} evidenceList
 * @param {any} field
 * @param {number} measuredSize
 * @param {any} goal
 * @param {any} [opts]
 * @returns {boolean}
 */
export function upgradeMeasuredStorageEvidence(evidenceList, field, measuredSize, goal, opts = {}) {
  if (!Array.isArray(evidenceList) || !field || typeof field !== 'object') return false;
  const pointerBytes = normalizePointerBytes(opts.pointerBytes);
  const declaredSize = field.size;
  if (!isConsistentStorageSize(declaredSize, pointerBytes)) return false;
  if (!isConsistentStorageSize(measuredSize, pointerBytes)) return false;
  if (measuredSize !== declaredSize) return false;
  const fit = opts.fit !== undefined ? opts.fit : typeFits(goal, field.type);
  if (fit === 'conflict') return false;

  if (opts.legacySizeFits === true) {
    if (isLegacyPointerType(field.type)) return false;
    const measured = evidence('size-fits', STORAGE_CONSISTENT_MEASURED_STRENGTH, {
      size: measuredSize,
      measured: true,
    });
    const idx = evidenceList.findIndex((e) => e && e.code === 'size-fits');
    if (idx >= 0) evidenceList[idx] = measured;
    else evidenceList.push(measured);
    return true;
  }

  const measured = evidence('storage-consistent', STORAGE_CONSISTENT_MEASURED_STRENGTH, {
    size: measuredSize,
    measured: true,
    pointerBytes,
    ...(opts.proofId ? { proofId: opts.proofId } : {}),
  });
  const idx = evidenceList.findIndex((e) => e && e.code === 'storage-consistent');
  if (idx >= 0) evidenceList[idx] = measured;
  else evidenceList.push(measured);
  return true;
}

/**
 * 全言語（C++ / ObjC / Swift）統一の access-proven 証拠を生成する（D7 修正）。
 * 必須契約（accessProven === true, 非空 proofId, producer/language 付き provenance,
 * loads + stores > 0, 意図一致・非匿名・非競合）を 1 つでも欠く場合は fail-closed で null を返す。
 *
 * @param {any|null|undefined} proof
 * @param {any|null|undefined} [intentContext]
 * @returns {any}
 */
export function buildAccessProvenEvidence(proof, intentContext) {
  if (!proof || proof.accessProven !== true) return null;
  if (typeof proof.proofId !== 'string' || !proof.proofId.trim()) return null;
  if (!proof.provenance || typeof proof.provenance !== 'object') return null;
  if (typeof proof.provenance.producer !== 'string' || !proof.provenance.producer.trim()) return null;
  if (typeof proof.provenance.language !== 'string' || !proof.provenance.language.trim()) return null;

  const parsedOffset = proof.offset == null ? null : Number(proof.offset);
  if (parsedOffset == null || !Number.isSafeInteger(parsedOffset) || parsedOffset < 0) return null;

  const loads = Number.isSafeInteger(proof.loads) && proof.loads >= 0 ? proof.loads : 0;
  const stores = Number.isSafeInteger(proof.stores) && proof.stores >= 0 ? proof.stores : 0;
  if (loads + stores <= 0) return null;

  if (intentContext?.anonymous || intentContext?.conflict) return null;
  if (intentContext && intentContext.hasIntentMatch === false) return null;

  return evidence('access-proven', 1, {
    proofId: proof.proofId.trim(),
    provenance: proof.provenance,
    source: proof.provenance?.language ?? null,
    className: proof.className ?? null,
    offset: proof.offset ?? null,
    size: proof.size ?? null,
    loads,
    stores,
  });
}

/**
 * 事前証明キャッシュ（C++ CxxMemberIndex や ObjC/Swift precomputedProof）を
 * 全言語共通の ProofRecord へ正規化する。必須要素が欠ける場合は fail-closed で null。
 *
 * @param {any|null|undefined} cls
 * @param {any|null|undefined} iv
 * @param {boolean} [isCxx]
 * @returns {any}
 */
export function extractPrecomputedProof(cls, iv, isCxx = false) {
  if (!iv || typeof iv !== 'object') return null;

  // 共通形式の事前証明キャッシュ（ObjC / Swift / C++ 共通経路）
  if (iv.precomputedProof && typeof iv.precomputedProof === 'object') {
    const p = iv.precomputedProof;
    if (p.accessProven !== true) return null;
    if (typeof p.proofId !== 'string' || !p.proofId.trim()) return null;
    if (!p.provenance || typeof p.provenance !== 'object') return null;
    return {
      proofId: p.proofId.trim(),
      accessProven: true,
      provenance: p.provenance,
      className: p.className ?? cls?.name ?? null,
      offset: p.offset ?? iv.offset ?? null,
      size: p.size ?? iv.size ?? null,
      loads: Number.isSafeInteger(p.loads) ? p.loads : (Number.isSafeInteger(iv.readCount) ? iv.readCount : 0),
      stores: Number.isSafeInteger(p.stores) ? p.stores : (Number.isSafeInteger(iv.writeCount) ? iv.writeCount : 0),
    };
  }

  // CxxMemberIndex 由来の IR 事前証明を共通 ProofRecord へ正規化
  if (isCxx && Array.isArray(iv.provenance) && iv.provenance.length > 0) {
    const first = iv.provenance[0];
    const receiver = first?.receiver;
    const member = first?.member;
    if (!receiver || !member || member.accessProven !== true) return null;
    const snapshotId = receiver.snapshotId ?? member.snapshotId ?? null;
    const receiverDigest = typeof receiver.digest === 'string' && receiver.digest.trim() ? receiver.digest.trim() : null;
    const memberDigest = typeof member.digest === 'string' && member.digest.trim() ? member.digest.trim() : null;
    if (!snapshotId || !receiverDigest || !memberDigest) return null;

    return {
      proofId: `cxx:${snapshotId}:${receiverDigest}:${memberDigest}`,
      accessProven: true,
      provenance: {
        producer: 'cxx-member-index',
        language: 'cxx',
        snapshotId,
        functionId: member.functionId ?? receiver.functionId ?? null,
        functionAddress: member.functionAddress ?? receiver.functionAddress ?? null,
        via: 'cxx-this',
        sources: iv.provenance,
      },
      className: cls?.name ?? null,
      offset: iv.offset ?? null,
      size: iv.size ?? null,
      loads: Number.isSafeInteger(iv.readCount) ? iv.readCount : 0,
      stores: Number.isSafeInteger(iv.writeCount) ? iv.writeCount : 0,
    };
  }

  return null;
}

function findFieldAccessors(cls, iv) {
  const out = { getter: null, setter: null };
  if (!cls || !iv) return out;
  const prop = iv.property || null;
  const wantGet = prop ? prop.getter : null;
  const wantSet = prop ? prop.setter : null;
  const methods = Array.isArray(cls.methods) ? cls.methods : [];

  if (wantGet || wantSet) {
    for (const m of methods) {
      if (!m || !m.sel || m.addr == null) continue;
      if (wantGet && m.sel === wantGet && !out.getter) out.getter = m;
      if (wantSet && m.sel === wantSet && !out.setter) out.setter = m;
      if ((!wantGet || out.getter) && (!wantSet || out.setter)) break;
    }
  }
  if (out.getter && out.setter) return out;

  for (const m of methods) {
    if (!m || !m.sel || m.addr == null) continue;
    const kind = accessorKind(m.sel, iv.name)
      || (prop ? accessorKind(m.sel, prop.name) : null);
    if (kind === 'getter' && !out.getter) out.getter = m;
    else if (kind === 'setter' && !out.setter) out.setter = m;
    if (out.getter && out.setter) break;
  }
  return out;
}

function resolveLiteralExactCode(hit, opts) {
  if (opts.mapExactTierToAsked === true) return 'field-name-asked';
  if (hit.exactTier === 'spelling') return 'field-name-exact-spelling';
  if (hit.exactTier === 'normalized') return 'field-name-exact-normalized';
  return 'field-name-asked';
}

/**
 * 候補レコードから型クラス中立・言語中立な証拠配列を組み立てる。
 *
 * @param {any} candidate  { cls, iv|field, match|nameHit, propHit?, fit?, ctx|context?, accessors?, proof? }
 * @param {any} goal
 * @param {any} [opts]
 *   - legacySizeFits: boolean (default false) — P3 純リファクタ比較用
 *   - legacyAccessVerified: boolean (default false) — P3 純リファクタ比較用
 *   - mapExactTierToAsked: boolean (default false) — D11 後方互換マッピング用
 *   - pointerBytes: number (default 8)
 * @returns {{
 *   evidence: Array<object>,
 *   askedByName: boolean,
 *   askedBySequence: boolean,
 *   askedByWords: boolean,
 *   askedByPlural: boolean,
 *   askedByPluralSequence: boolean,
 *   exactTier: 'spelling'|'normalized'|null,
 *   typeClass: 'primitive'|'pointer'|'objc-object'|'struct'|'unknown',
 *   accessors: { getter: any|null, setter: any|null }
 * }}
 */
export function buildFieldEvidence(candidate, goal, opts = {}) {
  const ev = [];
  const cls = candidate?.cls || candidate?.classInfo || {};
  const iv = candidate?.iv || candidate?.field || {};
  const ctx = candidate?.ctx || candidate?.context || {};
  const cxx = isCxxMemberField(iv, cls) || candidate?.source === 'cxx' || iv.source === 'cxx';

  const isPreset = !!(goal && goal.isPreset);
  const prop = iv.property || null;
  const nameHit = candidate?.match !== undefined ? candidate.match : (candidate?.nameHit ?? null);
  const pm = candidate?.propHit !== undefined
    ? candidate.propHit
    : (prop ? matchField(goal, prop.name) : null);

  const nameIsExactLiteral = !!(nameHit && nameHit.literal && nameHit.exact);
  const propIsExactLiteral = !!(pm && pm.literal && pm.exact);
  const propBeatsName = !isPreset && propIsExactLiteral && (
    !nameIsExactLiteral
    || (pm.exactTier === 'spelling' && nameHit.exactTier !== 'spelling')
  );
  const primaryNameHit = (!nameHit || propBeatsName) ? (pm || nameHit) : nameHit;
  const primaryName = primaryNameHit === pm && prop ? prop.name : iv.name;
  let primaryExactTier = null;

  if (primaryNameHit) {
    if (!isPreset && primaryNameHit.literal && primaryNameHit.exact) {
      const code = resolveLiteralExactCode(primaryNameHit, opts);
      primaryExactTier = primaryNameHit.exactTier === 'spelling' || primaryNameHit.exactTier === 'normalized'
        ? primaryNameHit.exactTier
        : null;
      ev.push(evidence(code, 1, {
        name: primaryName,
        term: primaryNameHit.term,
        ...(primaryExactTier ? { exactTier: primaryExactTier } : {}),
      }));
    } else if (!isPreset && primaryNameHit.literal && primaryNameHit.sequence) {
      ev.push(evidence('field-name-contains', 1, { name: primaryName, term: primaryNameHit.term }));
    } else if (!isPreset && primaryNameHit.literal && primaryNameHit.words) {
      ev.push(evidence('field-name-words', 1, { name: primaryName, term: primaryNameHit.term }));
    } else if (primaryNameHit.exact && (isPreset || primaryNameHit.score >= 0.85)) {
      ev.push(evidence('field-name-exact', primaryNameHit.score, { name: primaryName, term: primaryNameHit.term }));
    } else if (primaryNameHit.score >= 0.6) {
      ev.push(evidence('field-name-strong', primaryNameHit.score, { name: primaryName, term: primaryNameHit.term }));
    } else {
      ev.push(evidence('field-name-weak', Math.max(0.3, primaryNameHit.score), { name: primaryName, term: primaryNameHit.term }));
    }
  }

  const askedByName = !isPreset && !!(nameIsExactLiteral || propIsExactLiteral);
  const askedBySequence = !isPreset && !!((nameHit && nameHit.literal && nameHit.sequence) || (pm && pm.literal && pm.sequence));
  const isFullPluralHit = (/** @type {any} */ hit) => !!(hit && hit.isPluralMatch && hit.score >= 0.7 && hit.term === goal.text);
  const isPluralSeqHit = (/** @type {any} */ hit) => !!(isFullPluralHit(hit) && hit.score >= 0.89);
  const askedByWords = !isPreset && !!((nameHit && nameHit.literal && nameHit.words) || (pm && pm.literal && pm.words));
  const askedByPlural = !isPreset && !!(isFullPluralHit(nameHit) || isFullPluralHit(pm));
  const askedByPluralSequence = !isPreset && !!(isPluralSeqHit(nameHit) || isPluralSeqHit(pm));

  if (prop) {
    if (pm) {
      const redundantProp = !!(nameHit && !propBeatsName);
      ev.push(evidence('property-name', redundantProp ? Math.min(0.2, pm.score) : pm.score, {
        name: prop.name,
        term: pm.term,
        ivar: iv.name,
      }));
    }
    const pfit = typeFits(goal, prop.type || iv.declaredType);
    if (pfit === 'fit') ev.push(evidence('type-declared', 1, { type: prop.type }));
    else if (pfit === 'conflict' && !nameHit && !pm) {
      ev.push(evidence('type-conflict', 1, { type: prop.type }));
    }
  }

  const fit = candidate?.fit !== undefined ? candidate.fit : typeFits(goal, iv.type);
  if (fit === 'fit') ev.push(evidence('type-numeric', 1, { type: iv.type }));
  else if (fit === 'conflict') ev.push(evidence('type-conflict', 1, { type: iv.type }));

  const storageEv = buildStorageConsistentEvidence(iv, goal, {
    fit,
    pointerBytes: opts.pointerBytes,
    legacySizeFits: opts.legacySizeFits === true,
  });
  if (storageEv) ev.push(storageEv);

  if (ctx.categoryHit) {
    ev.push(evidence('class-category', 1, { className: cls.name, category: ctx.category }));
  }
  if (ctx.nameHit) {
    ev.push(evidence('class-name', ctx.nameHit.score, { className: cls.name, term: ctx.nameHit.term }));
  }
  if (ctx.siblings >= 2) {
    ev.push(evidence('sibling-fields', Math.min(1, ctx.siblings / 4), { n: ctx.siblings, className: cls.name }));
  }
  if (ctx.selectors) {
    ev.push(evidence('selector-match', Math.min(1, ctx.selectors / 3), { n: ctx.selectors, className: cls.name }));
  }
  if (ctx.strings) {
    ev.push(evidence('class-string', Math.min(1, ctx.strings / 3), { n: ctx.strings, className: cls.name }));
  }
  if (ctx.vendorConflict && (!askedByName || isPreset)) {
    const sure = ctx.vendor && ctx.vendor.confidence === 'high';
    ev.push(evidence(sure ? 'third-party-class' : 'library-prefix-class', 1, {
      className: cls.name,
      vendor: ctx.vendor?.vendor ?? null,
      kind: ctx.vendor?.kind ?? null,
      via: ctx.vendor?.via ?? null,
      classes: ctx.vendor?.classes || null,
    }));
  }

  const accessors = candidate?.accessors || findFieldAccessors(cls, iv);
  if (accessors.getter || accessors.setter) {
    ev.push(evidence('accessor-name', accessors.getter && accessors.setter ? 1 : 0.7, {
      getter: accessors.getter ? accessors.getter.sel : null,
      setter: accessors.setter ? accessors.setter.sel : null,
      className: cls.name,
    }));
  }

  // D7: C++ 名前付きメンバへの無料 access-verified を廃止し、全言語共通の access-proven に統一
  const hasIntentMatch = !!(nameHit || pm || ctx.nameHit || ctx.categoryHit);
  if (opts.legacyAccessVerified === true) {
    if (cxx && !iv.anonymous && !iv.conflict && hasIntentMatch) {
      ev.push(evidence('access-verified', 1, {
        className: cls.name,
        offset: iv.offset,
        size: iv.size,
        provenance: iv.provenance,
        source: 'cxx',
        loads: iv.readCount,
        stores: iv.writeCount,
      }));
    }
  } else {
    const proof = candidate?.proof ?? extractPrecomputedProof(cls, iv, cxx);
    const provenEv = buildAccessProvenEvidence(proof, {
      anonymous: !!iv.anonymous,
      conflict: !!iv.conflict,
      hasIntentMatch,
    });
    if (provenEv) ev.push(provenEv);
  }

  return {
    evidence: ev,
    askedByName,
    askedBySequence,
    askedByWords,
    askedByPlural,
    askedByPluralSequence,
    exactTier: primaryExactTier,
    typeClass: classifyFieldTypeClass(iv),
    accessors,
  };
}
