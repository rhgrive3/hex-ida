/*
 * Pinpoint 候補生成・名前一致分類・クラス文脈・レーン分離（Lane L1）。
 *
 * 責務:
 *   1. ObjC / C++ / Swift のフィールド表を統合し、生候補レコードを収集する。
 *   2. ivar 名と property 名の matchField 結果を統合し、D11 の一致段
 *      （askedSpelling / askedNormalized / sequence / words / vocab）を分類する。
 *   3. クラス単位の独立文脈（カテゴリ、クラス名一致、兄弟フィールド、セレクタ、
 *      文字列参照、SDK ベンダ）を構築する。
 *   4. アクセサ候補（getter / setter）を名前規則とプロパティメタデータから探す。
 *   5. 候補の絞り込みと recallLane マーキング（語彙救済・匿名 C++ 構造候補）を行う。
 *
 * 非責務:
 *   - 証拠配列の組み立て・LR 計算（L2: js/pinpoint/evidence-build.js）
 *   - prior / fuse / 検証ループ / decide（L3: js/pinpoint/rank-core.js）
 */
import {
  matchField,
  typeFits,
  accessorKind,
  matchText,
  matchName,
  normalizeFieldName,
  fieldRole,
} from '../goals.js';
import { plainFieldName } from '../fields.js';
import { isCxxMemberField } from '../analysis/cxx/member-index.js';
import { composePinpointFields } from '../pinpoint-fields.js';
import { vendorsOf, vendorOf, vendorConflicts } from '../vendors.js';

/** 目的 ID → アプリ地図カテゴリの対応。 */
export const GOAL_TO_CATEGORY = Object.freeze({
  hp: Object.freeze(['battle', 'character']),
  attack: Object.freeze(['battle', 'character']),
  defense: Object.freeze(['battle', 'character']),
  damage: Object.freeze(['battle']),
  money: Object.freeze(['purchase', 'item']),
  gacha: Object.freeze(['gacha']),
  purchase: Object.freeze(['purchase']),
  login: Object.freeze(['login']),
  ads: Object.freeze(['ads']),
  save: Object.freeze(['save']),
  network: Object.freeze(['network']),
  score: Object.freeze(['ranking']),
  level: Object.freeze(['character']),
  stamina: Object.freeze(['character', 'battle']),
  item: Object.freeze(['item']),
  anticheat: Object.freeze(['anticheat']),
  speed: Object.freeze(['character', 'battle']),
  cooldown: Object.freeze(['battle', 'character']),
  crypto: Object.freeze(['anticheat', 'save', 'network']),
});

/** 完全一致があるとき、語並び・語彙の一致候補を recallLane として後ろへ足す上限。 */
export const MAX_LEXICAL_RESCUE = 64;

/** D11 名前一致段の正規識別子。 */
export const NAME_MATCH_TIER = Object.freeze({
  ASKED_SPELLING: 'askedSpelling',
  ASKED_NORMALIZED: 'askedNormalized',
  SEQUENCE: 'sequence',
  WORDS: 'words',
  VOCAB: 'vocab',
});

const UTF8_ENCODER = typeof TextEncoder === 'function' ? new TextEncoder() : null;

function utf8ByteLength(text) {
  if (typeof text !== 'string' || !text.length) return 0;
  if (UTF8_ENCODER) return UTF8_ENCODER.encode(text).byteLength;
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) { bytes += 4; i++; }
      else bytes += 3;
    } else bytes += 3;
  }
  return bytes;
}

/**
 * Swift メタデータモデル（buildSwiftMetadataModel の出力）または
 * 既に FieldIndex 互換の Swift クラス表から、候補収集用のクラス配列へ正規化する。
 */
export function adaptSwiftFields(swiftInput) {
  if (!swiftInput) return [];
  if (swiftInput.classes instanceof Map) {
    const out = [];
    for (const cls of swiftInput.classes.values()) {
      if (!cls || !cls.name) continue;
      out.push(cls.source === 'swift' ? cls : Object.assign({}, cls, { source: 'swift' }));
    }
    return out;
  }
  const types = Array.isArray(swiftInput.types) ? swiftInput.types : [];
  if (!types.length) return [];
  const out = [];
  for (const t of types) {
    if (!t || (t.kind !== 'class' && t.kind !== 'struct')) continue;
    const className = t.qualifiedName || t.name;
    if (!className) continue;
    const ivars = [];
    for (let i = 0; i < (t.fields || []).length; i++) {
      const f = t.fields[i];
      if (!f || f.indirect || typeof f.name !== 'string' || !f.name) continue;
      const offset = Number.isSafeInteger(f.offset) ? f.offset : null;
      const size = Number.isSafeInteger(f.size) && f.size > 0 ? f.size : null;
      ivars.push({
        name: f.name,
        offset,
        size,
        type: f.type || { kind: 'unknown', raw: f.mangledType || null },
        mangledType: f.mangledType || null,
        mutable: f.mutable ?? null,
        property: f.property || null,
        source: 'swift',
        swiftKind: t.kind,
        key: `swift:${className}#${offset ?? i}#${f.name}`,
      });
    }
    if (!ivars.length) continue;
    out.push({
      name: className,
      superName: t.superName || null,
      instanceSize: Number.isSafeInteger(t.instanceSize) ? t.instanceSize : 0,
      ivars,
      methods: Array.isArray(t.methods) ? t.methods : [],
      source: 'swift',
      swiftKind: t.kind,
    });
  }
  return out;
}

/**
 * ObjC / C++ / Swift のフィールド表を単一の決定的なビューへ統合する。
 * Swift 入力が省略された場合は composePinpointFields(fields, cxxFields) をそのまま返す。
 */
export function composeCandidateFields(fields, cxxFields, swiftInput = null) {
  const base = composePinpointFields(fields, cxxFields);
  const swiftClasses = adaptSwiftFields(swiftInput);
  if (!swiftClasses.length) return base;

  const classes = new Map(base?.classes || []);
  const existingByName = new Map();
  for (const cls of classes.values()) {
    if (!cls || !cls.name) continue;
    let names = existingByName.get(cls.name);
    if (!names) {
      names = new Set();
      existingByName.set(cls.name, names);
    }
    for (const iv of cls.ivars || []) {
      if (iv && typeof iv.name === 'string') names.add(iv.name);
    }
  }

  let added = 0;
  for (const scls of swiftClasses) {
    const existingFields = existingByName.get(scls.name);
    const uniqueIvars = existingFields
      ? (scls.ivars || []).filter((iv) => iv && typeof iv.name === 'string' && !existingFields.has(iv.name))
      : (scls.ivars || []);
    if (!uniqueIvars.length) continue;
    const entry = uniqueIvars === scls.ivars
      ? scls
      : Object.assign({}, scls, { ivars: uniqueIvars });
    classes.set(Symbol(`swift:${scls.name}`), entry);
    if (!existingFields) {
      existingByName.set(scls.name, new Set(uniqueIvars.map((iv) => iv.name)));
    } else {
      for (const iv of uniqueIvars) existingFields.add(iv.name);
    }
    added += uniqueIvars.length;
  }

  if (!added) return base;
  return {
    classes,
    classCount: classes.size,
    fieldCount: (base?.fieldCount || 0) + added,
    classInfo: (name) => base?.classInfo?.(name) || null,
    ownerOf: (addr) => base?.ownerOf?.(addr) || null,
    ownersOf: (addr) => base?.ownersOf?.(addr) || [],
  };
}

/**
 * 目的の文字列を実際に参照しているクラスごとの参照回数を集計する（推測しない）。
 *
 * @param {object} goal
 * @param {{ program?: object, fields?: object, strings?: Array, matchedStrings?: Array }} opts
 * @returns {Map<string, number>}
 */
export function classesReferencingGoalStrings(goal, opts) {
  const out = new Map();
  const o = opts || {};
  const { program, fields, strings } = o;
  if (!program || !fields) return out;

  const matched = [];
  if (Array.isArray(o.matchedStrings)) {
    for (let i = 0; i < o.matchedStrings.length; i++) {
      const ms = o.matchedStrings[i];
      if (ms && ms.score >= 0.5) matched.push({ s: ms, m: ms });
    }
  } else {
    if (!strings || !strings.length) return out;
    for (const s of strings) {
      const m = matchText(goal, s.text);
      if (m && m.score >= 0.5) matched.push({ s, m });
    }
  }
  matched.sort((a, b) => b.m.score - a.m.score);

  for (const { s } of matched.slice(0, 120)) {
    const bytes = Number.isSafeInteger(s.byteLength) && s.byteLength > 0
      ? s.byteLength
      : utf8ByteLength(s.text);
    const span = BigInt(Math.max(1, Math.min(bytes, 256)));
    for (const u of program.functionsReferencing(s.addr, span, 20)) {
      if (u.addr == null) continue;
      const owner = fields.ownerOf(u.addr);
      if (!owner) continue;
      out.set(owner.className, (out.get(owner.className) || 0) + 1);
    }
  }
  return out;
}

/**
 * 1 クラス分の独立文脈（カテゴリ、クラス名一致、兄弟フィールド数、セレクタ数、
 * 文字列参照数、SDK ベンダ情報）を構築する。
 */
export function buildClassContext(cls, goal, categoryOf, classStringHits, vendors, precomputedSiblings = null) {
  const cxx = cls.source === 'cxx';
  const info = cxx ? null : (categoryOf ? categoryOf.get(cls.name) || null : null);
  const wanted = goal && Object.hasOwn(GOAL_TO_CATEGORY, goal.id) ? GOAL_TO_CATEGORY[goal.id] : [];
  const nameHit = cxx && cls.classIdentity?.kind !== 'named' ? null : matchText(goal, cls.name);

  let siblings = 0;
  if (typeof precomputedSiblings === 'number') {
    siblings = precomputedSiblings;
  } else {
    for (const iv of cls.ivars || []) {
      const ivHit = (!cxx || !iv.anonymous) && matchField(goal, iv.name);
      const prHit = iv.property ? matchField(goal, iv.property.name) : null;
      if (ivHit || prHit) siblings++;
    }
  }

  let selectors = 0;
  for (const m of (cls.methods || []).slice(0, 120)) {
    if (m.sel && matchName(goal, m.sel)) selectors++;
  }

  const vendor = vendorOf(cls.name, vendors);
  return {
    info,
    category: info ? info.category : null,
    categoryHit: !!(info && wanted.includes(info.category)),
    nameHit,
    siblings,
    selectors,
    strings: cxx ? 0 : ((classStringHits && classStringHits.get(cls.name)) || 0),
    vendor,
    vendorConflict: vendorConflicts(goal?.id, vendor),
  };
}

/**
 * ivar 名と property 名の matchField 結果を統合し、一次一致と D11 一致段を決定する。
 *
 * 優先順位（非プリセット時）:
 *   askedSpelling > askedNormalized > (ivar 優先)
 *
 * @returns {{
 *   primaryNameHit: object|null,
 *   primaryName: string,
 *   matchedVia: 'ivar'|'property'|null,
 *   tier: 'askedSpelling'|'askedNormalized'|'sequence'|'words'|'vocab'|null,
 *   vocabStrength: 'exact'|'strong'|'weak'|null,
 *   exactTier: 'spelling'|'normalized'|null,
 *   isPluralMatch: boolean,
 *   askedByName: boolean,
 *   askedBySpelling: boolean,
 *   askedByNormalized: boolean,
 *   askedBySequence: boolean,
 *   askedByWords: boolean,
 * }}
 */
export function classifyFieldNameMatch(goal, iv, nameHit, propHit) {
  const isPreset = !!(goal && goal.isPreset);
  const prop = iv?.property || null;
  const pm = propHit !== undefined ? propHit : (prop ? matchField(goal, prop.name) : null);

  let primaryNameHit = null;
  let matchedVia = null;
  if (!nameHit) {
    primaryNameHit = pm || null;
    matchedVia = pm ? 'property' : null;
  } else if (!pm) {
    primaryNameHit = nameHit;
    matchedVia = 'ivar';
  } else if (!isPreset) {
    const pmSpelling = pm.exactTier === 'spelling';
    const ivSpelling = nameHit.exactTier === 'spelling';
    const pmExact = !!(pm.literal && pm.exact);
    const ivExact = !!(nameHit.literal && nameHit.exact);
    if ((pmSpelling && !ivSpelling) || (pmExact && !ivExact)) {
      primaryNameHit = pm;
      matchedVia = 'property';
    } else {
      primaryNameHit = nameHit;
      matchedVia = 'ivar';
    }
  } else {
    primaryNameHit = nameHit;
    matchedVia = 'ivar';
  }

  const primaryName = matchedVia === 'property' && prop ? prop.name : (iv?.name || '');

  let tier = null;
  let vocabStrength = null;
  let exactTier = null;
  if (primaryNameHit) {
    if (!isPreset && primaryNameHit.literal && primaryNameHit.exact) {
      exactTier = primaryNameHit.exactTier === 'spelling' ? 'spelling' : 'normalized';
      tier = exactTier === 'spelling'
        ? NAME_MATCH_TIER.ASKED_SPELLING
        : NAME_MATCH_TIER.ASKED_NORMALIZED;
    } else if (!isPreset && primaryNameHit.literal && primaryNameHit.sequence) {
      tier = NAME_MATCH_TIER.SEQUENCE;
    } else if (!isPreset && primaryNameHit.literal && primaryNameHit.words) {
      tier = NAME_MATCH_TIER.WORDS;
    } else {
      tier = NAME_MATCH_TIER.VOCAB;
      if (primaryNameHit.exact) vocabStrength = 'exact';
      else if (primaryNameHit.score >= 0.6) vocabStrength = 'strong';
      else vocabStrength = 'weak';
    }
  }

  const askedBySpelling = !isPreset && !!(
    (nameHit && nameHit.literal && nameHit.exact && nameHit.exactTier === 'spelling') ||
    (pm && pm.literal && pm.exact && pm.exactTier === 'spelling')
  );
  const askedByName = !isPreset && !!(
    (nameHit && nameHit.literal && nameHit.exact) ||
    (pm && pm.literal && pm.exact)
  );
  const askedByNormalized = askedByName && !askedBySpelling;
  const askedBySequence = !isPreset && !!(
    (nameHit && nameHit.literal && nameHit.sequence) ||
    (pm && pm.literal && pm.sequence)
  );
  const askedByWords = !isPreset && !!(
    (nameHit && nameHit.literal && nameHit.words) ||
    (pm && pm.literal && pm.words)
  );

  return {
    primaryNameHit,
    primaryName,
    matchedVia,
    tier,
    vocabStrength,
    exactTier,
    isPluralMatch: !!primaryNameHit?.isPluralMatch,
    askedByName,
    askedBySpelling,
    askedByNormalized,
    askedBySequence,
    askedByWords,
  };
}

/**
 * クラスのメソッド表から ivar / property に対応する getter / setter 候補を名前規則で探す。
 *
 * @returns {{ getter: object|null, setter: object|null }}
 */
export function findAccessors(cls, iv) {
  const out = { getter: null, setter: null };
  const prop = iv?.property || null;
  const wantGet = prop ? prop.getter : null;
  const wantSet = prop ? prop.setter : null;
  const methods = cls?.methods || [];

  if (wantGet || wantSet) {
    for (const m of methods) {
      if (!m.sel || m.addr == null) continue;
      if (wantGet && m.sel === wantGet && !out.getter) out.getter = m;
      if (wantSet && m.sel === wantSet && !out.setter) out.setter = m;
      if ((!wantGet || out.getter) && (!wantSet || out.setter)) break;
    }
  }
  if (out.getter && out.setter) return out;

  for (const m of methods) {
    if (!m.sel || m.addr == null) continue;
    const kind = accessorKind(m.sel, iv.name) ||
      (prop ? accessorKind(m.sel, prop.name) : null);
    if (kind === 'getter' && !out.getter) out.getter = m;
    else if (kind === 'setter' && !out.setter) out.setter = m;
    if (out.getter && out.setter) break;
  }
  return out;
}

/**
 * 統合フィールド表全体から候補レコード（生候補＋文脈＋名前一致分類＋アクセサ候補）を収集する。
 *
 * @param {object} goal
 * @param {{
 *   fields?: object, cxxFields?: object, swiftFields?: object, swiftModel?: object,
 *   program?: object, strings?: Array, matchedStrings?: Array, map?: object
 * }} opts
 * @returns {{
 *   fields: object|null,
 *   universe: number,
 *   raw: Array<object>,
 * }}
 */
export function collectFieldCandidates(goal, opts) {
  const o = opts || {};
  const fields = composeCandidateFields(o.fields, o.cxxFields, o.swiftFields || o.swiftModel || null);
  if (!goal || !fields || !fields.classCount) {
    return { fields: fields || null, universe: 0, raw: [] };
  }

  const categoryOf = new Map();
  if (o.map && o.map.classes) {
    for (const c of o.map.classes) categoryOf.set(c.name, c);
  }
  const classStringHits = classesReferencingGoalStrings(goal, {
    program: o.program,
    fields,
    strings: o.strings,
    matchedStrings: o.matchedStrings,
  });
  const vendors = vendorsOf(fields);

  let universe = 0;
  const raw = [];
  for (const cls of fields.classes.values()) {
    const ivars = cls.ivars || [];
    const clsCxx = cls.source === 'cxx';
    // ivar ごとの matchField を 1 回だけ計算して siblings 集計と候補抽出で共有する
    const perIvar = new Array(ivars.length);
    let siblings = 0;
    for (let i = 0; i < ivars.length; i++) {
      const iv = ivars[i];
      const nameHit = (clsCxx && iv.anonymous) ? null : matchField(goal, iv.name);
      const propHit = iv.property ? matchField(goal, iv.property.name) : null;
      if (nameHit || propHit) siblings++;
      perIvar[i] = { nameHit, propHit };
    }

    const ctx = buildClassContext(cls, goal, categoryOf, classStringHits, vendors, siblings);
    for (let i = 0; i < ivars.length; i++) {
      const iv = ivars[i];
      universe++;
      const cxx = isCxxMemberField(iv, cls);
      if ((cls.source === 'cxx' || iv.source === 'cxx') && !cxx) continue;
      const swift = !cxx && (cls.source === 'swift' || iv.source === 'swift');
      const source = cxx ? 'cxx' : (swift ? 'swift' : 'objc');
      const { nameHit, propHit } = perIvar[i];
      const fit = typeFits(goal, iv.type);
      if (!cxx && fit === 'conflict' && !nameHit && !propHit) continue;
      if (!cxx && !nameHit && !propHit && !ctx.categoryHit && !ctx.nameHit) continue;

      const nameMatch = classifyFieldNameMatch(goal, iv, nameHit, propHit);
      const accessors = findAccessors(cls, iv);
      const key = cxx
        ? iv.key
        : (swift
          ? (iv.key || `swift:${cls.name}#${iv.offset ?? i}#${iv.name}`)
          : `${cls.name}#${iv.offset}#${iv.name}`);

      raw.push({
        key,
        source,
        cls,
        iv,
        cxx,
        swift,
        nameHit,
        propHit,
        nameMatch,
        fit,
        ctx,
        accessors,
        plain: plainFieldName(iv.name),
        normalized: normalizeFieldName(iv.name),
        role: fieldRole(iv.name),
      });
    }
  }

  return { fields, universe, raw };
}

/**
 * 証拠構築済みの候補配列に対して、完全一致枠・語彙救済（MAX_LEXICAL_RESCUE）・
 * 匿名 C++ 構造候補のレーン分離（recallLane）を行う。
 *
 * @param {Array<object>} candidates
 * @param {number} universe
 * @param {{ maxLexicalRescue?: number }} [opts]
 * @returns {{
 *   candidates: Array<object>,
 *   byNameCount: number,
 *   bySpellingCount: number,
 *   askedCount: number,
 *   lexicalRescueCount: number,
 *   structuralCount: number,
 *   narrowed: boolean,
 *   priorCount: number,
 * }}
 */
export function narrowFieldCandidates(candidates, universe, opts = {}) {
  const list = Array.isArray(candidates) ? candidates : [];
  const maxLexicalRescue = Number.isSafeInteger(opts.maxLexicalRescue) && opts.maxLexicalRescue >= 0
    ? opts.maxLexicalRescue
    : MAX_LEXICAL_RESCUE;

  const byName = list.filter((c) => c.askedByName);
  const bySpellingCount = byName.filter((c) => c.askedBySpelling).length;
  let asked;
  let lexicalRescueCount = 0;

  if (byName.length) {
    const exactKeys = new Set(byName.map((c) => c.key));
    const lexical = list
      .filter((c) => !exactKeys.has(c.key) && (c.askedBySequence || c.askedByWords))
      .sort((a, b) => (Number(b.askedBySequence) - Number(a.askedBySequence))
        || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
      .slice(0, maxLexicalRescue);
    for (const c of lexical) c.recallLane = true;
    lexicalRescueCount = lexical.length;
    asked = byName.concat(lexical);
  } else {
    asked = list.filter((c) => c.askedBySequence || c.askedByWords);
  }

  const narrowed = asked.length > 0 && (asked.length < list.length || asked.length < universe);
  let structuralCount = 0;
  let outCandidates;
  if (asked.length) {
    const keys = new Set(asked.map((c) => c.key));
    const structural = list.filter((c) => c.source === 'cxx' && !keys.has(c.key));
    for (const c of structural) c.recallLane = true;
    structuralCount = structural.length;
    outCandidates = asked.concat(structural);
  } else {
    outCandidates = list.slice();
  }

  const priorCount = narrowed
    ? Math.max(1, byName.length || asked.length)
    : Math.max(0, universe || 0);

  return {
    candidates: outCandidates,
    byNameCount: byName.length,
    bySpellingCount,
    askedCount: asked.length,
    lexicalRescueCount,
    structuralCount,
    narrowed,
    priorCount,
  };
}
