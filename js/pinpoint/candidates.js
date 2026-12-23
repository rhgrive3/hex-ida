// @ts-check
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
import { referenceSpans } from '../analysis/auto-rank-bounds.js';
import { autoFieldCandidates, autoClassLabels } from '../analysis/auto-rank-fields.js';
import {
  lookupForAutoGoal,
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
import { createPeripheralOwnerCheck } from '../purpose-scope.js';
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

// adaptCxxMembers 経由で正規化された C++ メンバ ivar を識別する内部 WeakSet。
// ObjC クラスに偽装された ivar.source === 'cxx' を拒否する契約を維持しつつ、
// opts.cxxMembers / opts.fields?.cxxMembers 経由の正規入力を許可する。
const adaptedCxxMembers = new WeakSet();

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

function normalizeSwiftIvar(className, f, index, swiftKind = null) {
  if (!f || f.indirect) return null;
  const name = typeof f.name === 'string' && f.name
    ? f.name
    : (typeof f.fieldName === 'string' && f.fieldName ? f.fieldName : null);
  if (!name) return null;
  const offset = Number.isSafeInteger(f.offset) && f.offset >= 0 ? f.offset : null;
  const size = Number.isSafeInteger(f.size) && f.size > 0 ? f.size : null;
  return {
    name,
    offset,
    physicalOffsetKnown: offset !== null,
    size,
    type: f.type || { kind: 'unknown', raw: f.mangledType || f.rawType || null },
    mangledType: f.mangledType || f.rawType || null,
    mutable: f.mutable ?? null,
    property: f.property || null,
    source: 'swift',
    swiftKind: f.swiftKind || swiftKind || null,
    key: f.key || `swift:${className}#${offset ?? index}#${name}`,
  };
}

function adaptSwiftClassEntry(cls) {
  if (!cls) return null;
  const className = cls.qualifiedName || cls.name || cls.className;
  if (!className || typeof className !== 'string') return null;
  const rawList = Array.isArray(cls.ivars)
    ? cls.ivars
    : (Array.isArray(cls.fields) ? cls.fields : null);
  if (!rawList) return null;
  const ivars = [];
  for (let i = 0; i < rawList.length; i++) {
    const norm = normalizeSwiftIvar(className, rawList[i], i, cls.swiftKind || cls.kind || null);
    if (norm) ivars.push(norm);
  }
  if (!ivars.length) return null;
  return {
    name: className,
    superName: cls.superName || null,
    instanceSize: Number.isSafeInteger(cls.instanceSize) ? cls.instanceSize : 0,
    ivars,
    methods: Array.isArray(cls.methods) ? cls.methods : [],
    source: 'swift',
    swiftKind: cls.swiftKind || cls.kind || null,
  };
}

/**
 * Swift メタデータモデル（buildSwiftMetadataModel の出力）、FieldIndex 互換の
 * Swift クラス表（Map / { classes: Map }）、またはクラス/フラットフィールド配列から、
 * 候補収集用の統一クラス配列へ正規化する。
 */
export function adaptSwiftFields(swiftInput) {
  if (!swiftInput) return [];
  if (swiftInput instanceof Map) {
    const out = [];
    for (const cls of swiftInput.values()) {
      const entry = adaptSwiftClassEntry(cls);
      if (entry) out.push(entry);
    }
    return out;
  }
  if (swiftInput.classes instanceof Map) {
    return adaptSwiftFields(swiftInput.classes);
  }
  if (Array.isArray(swiftInput.types)) {
    const out = [];
    for (const t of swiftInput.types) {
      if (!t || (t.kind !== 'class' && t.kind !== 'struct')) continue;
      const entry = adaptSwiftClassEntry(t);
      if (entry) out.push(entry);
    }
    return out;
  }
  if (Array.isArray(swiftInput)) {
    const out = [];
    const grouped = new Map();
    for (let i = 0; i < swiftInput.length; i++) {
      const item = swiftInput[i];
      if (!item || typeof item !== 'object') continue;
      if (Array.isArray(item.ivars) || Array.isArray(item.fields)) {
        if (item.kind && item.kind !== 'class' && item.kind !== 'struct') continue;
        const entry = adaptSwiftClassEntry(item);
        if (entry) out.push(entry);
        continue;
      }
      const className = item.className || item.qualifiedName || item.owner;
      if (!className || typeof className !== 'string') continue;
      let list = grouped.get(className);
      if (!list) {
        list = [];
        grouped.set(className, list);
      }
      const norm = normalizeSwiftIvar(className, item, list.length, item.swiftKind || item.kind || null);
      if (norm) list.push(norm);
    }
    for (const [className, ivars] of grouped) {
      if (!ivars.length) continue;
      out.push({
        name: className,
        superName: null,
        instanceSize: 0,
        ivars,
        methods: [],
        source: 'swift',
        swiftKind: ivars[0]?.swiftKind || null,
      });
    }
    return out;
  }
  return [];
}

function normalizeCxxMemberIvar(className, m, index) {
  if (!m || typeof m !== 'object') return null;
  const name = typeof m.name === 'string' && m.name
    ? m.name
    : (typeof m.memberName === 'string' && m.memberName
      ? m.memberName
      : (typeof m.fieldName === 'string' && m.fieldName ? m.fieldName : null));
  if (!name) return null;
  const offset = Number.isSafeInteger(m.offset) && m.offset >= 0 ? m.offset : null;
  const size = Number.isSafeInteger(m.size) && m.size > 0 ? m.size : null;
  const iv = {
    name,
    offset,
    physicalOffsetKnown: offset !== null,
    size,
    type: m.type || { kind: 'unknown', raw: m.rawType || null },
    property: m.property || null,
    anonymous: !!m.anonymous,
    source: 'cxx',
    classIdentity: m.classIdentity || { kind: 'named', className },
    key: m.key || `cxx:${className}#${offset ?? index}#${name}`,
  };
  if (m.addr != null) iv.addr = m.addr;
  if (Array.isArray(m.sites)) iv.sites = m.sites;
  adaptedCxxMembers.add(iv);
  return iv;
}

function adaptCxxClassEntry(cls) {
  if (!cls || typeof cls !== 'object') return null;
  const className = cls.name || cls.className || cls.qualifiedName;
  if (!className || typeof className !== 'string') return null;
  const rawList = Array.isArray(cls.ivars)
    ? cls.ivars
    : (Array.isArray(cls.members)
      ? cls.members
      : (Array.isArray(cls.fields) ? cls.fields : null));
  if (!rawList) return null;
  const ivars = [];
  for (let i = 0; i < rawList.length; i++) {
    const norm = normalizeCxxMemberIvar(className, rawList[i], i);
    if (norm) ivars.push(norm);
  }
  if (!ivars.length) return null;
  return {
    name: className,
    superName: cls.superName || null,
    instanceSize: Number.isSafeInteger(cls.instanceSize) ? cls.instanceSize : 0,
    ivars,
    methods: Array.isArray(cls.methods) ? cls.methods : [],
    source: 'cxx',
    classIdentity: cls.classIdentity || { kind: 'named', className },
  };
}

/**
 * C++ メンバ一覧（Array / Map / { classes: Map }）から、候補収集用の統一クラス配列へ正規化する。
 */
export function adaptCxxMembers(cxxMembersInput) {
  if (!cxxMembersInput) return [];
  if (cxxMembersInput instanceof Map) {
    const out = [];
    for (const cls of cxxMembersInput.values()) {
      const entry = adaptCxxClassEntry(cls);
      if (entry) out.push(entry);
    }
    return out;
  }
  if (cxxMembersInput.classes instanceof Map) {
    return adaptCxxMembers(cxxMembersInput.classes);
  }
  if (Array.isArray(cxxMembersInput)) {
    const out = [];
    const grouped = new Map();
    for (let i = 0; i < cxxMembersInput.length; i++) {
      const item = cxxMembersInput[i];
      if (!item || typeof item !== 'object') continue;
      if (Array.isArray(item.ivars) || Array.isArray(item.members) || Array.isArray(item.fields)) {
        const entry = adaptCxxClassEntry(item);
        if (entry) out.push(entry);
        continue;
      }
      const className = item.className || item.owner || item.qualifiedName;
      if (!className || typeof className !== 'string') continue;
      let list = grouped.get(className);
      if (!list) {
        list = [];
        grouped.set(className, list);
      }
      const norm = normalizeCxxMemberIvar(className, item, list.length);
      if (norm) list.push(norm);
    }
    for (const [className, ivars] of grouped) {
      if (!ivars.length) continue;
      out.push({
        name: className,
        superName: null,
        instanceSize: 0,
        ivars,
        methods: [],
        source: 'cxx',
        classIdentity: { kind: 'named', className },
      });
    }
    return out;
  }
  return [];
}

function collectAdaptedClasses(inputs, adapter) {
  if (!inputs) return [];
  if (Array.isArray(inputs)) {
    // 呼び出し側が複数ソース配列（例: [o.swiftModel, o.fields?.swiftClasses]）を渡すケースと
    // 単一の要素配列（例: [{ className, name }]）を区別するため、composeCandidateFields 側で
    // 複数ソースを展開して渡す。
    return adapter(inputs);
  }
  return adapter(inputs);
}

/**
 * ObjC / C++ / Swift のフィールド表を単一の決定的なビューへ統合する。
 * 追加の Swift / C++ メンバ入力が省略された場合は composePinpointFields(fields, cxxFields) をそのまま返す。
 */
export function composeCandidateFields(fields, cxxFields, swiftInput = null, cxxMembersInput = null) {
  const base = composePinpointFields(fields, cxxFields);
  const extraClasses = [];

  const swiftList = Array.isArray(swiftInput) && /** @type {any} */ (swiftInput).__multiSource
    ? swiftInput
    : (swiftInput ? [swiftInput] : []);
  for (const src of swiftList) {
    for (const cls of collectAdaptedClasses(src, adaptSwiftFields)) {
      extraClasses.push({ tag: 'swift', cls });
    }
  }

  const cxxList = Array.isArray(cxxMembersInput) && /** @type {any} */ (cxxMembersInput).__multiSource
    ? cxxMembersInput
    : (cxxMembersInput ? [cxxMembersInput] : []);
  for (const src of cxxList) {
    for (const cls of collectAdaptedClasses(src, adaptCxxMembers)) {
      extraClasses.push({ tag: 'cxx', cls });
    }
  }

  if (!extraClasses.length) return base;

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
  for (const { tag, cls: extraCls } of extraClasses) {
    const existingFields = existingByName.get(extraCls.name);
    const uniqueIvars = existingFields
      ? (extraCls.ivars || []).filter((iv) => iv && typeof iv.name === 'string' && !existingFields.has(iv.name))
      : (extraCls.ivars || []);
    if (!uniqueIvars.length) continue;
    const entry = uniqueIvars === extraCls.ivars
      ? extraCls
      : Object.assign({}, extraCls, { ivars: uniqueIvars });
    classes.set(Symbol(`${tag}:${extraCls.name}`), entry);
    if (!existingFields) {
      existingByName.set(extraCls.name, new Set(uniqueIvars.map((iv) => iv.name)));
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
 * @param {any} goal
 * @param {{ program?: any, fields?: any, strings?: Array, matchedStrings?: Array }} opts
 * @returns {Map<string, number>}
 */
const FIELD_TRIGRAM_INDEX_CACHE = new WeakMap();

function addWordTrigrams(map, text, cls) {
  if (typeof text !== 'string' || text.length < 3) return;
  const lower = text.toLowerCase();
  for (let i = 0; i <= lower.length - 3; i++) {
    const c0 = lower.charCodeAt(i);
    const c1 = lower.charCodeAt(i + 1);
    const c2 = lower.charCodeAt(i + 2);
    // Only index alphanumeric trigrams (matchField normalizes to [a-z0-9 ])
    if (
      ((c0 >= 97 && c0 <= 122) || (c0 >= 48 && c0 <= 57)) &&
      ((c1 >= 97 && c1 <= 122) || (c1 >= 48 && c1 <= 57)) &&
      ((c2 >= 97 && c2 <= 122) || (c2 >= 48 && c2 <= 57))
    ) {
      const tri = lower.slice(i, i + 3);
      let bucket = map.get(tri);
      if (!bucket) {
        bucket = new Set();
        map.set(tri, bucket);
      }
      bucket.add(cls);
    }
  }
}

function getFieldTrigramIndex(fields) {
  if (!fields || !fields.classes) return null;
  let totalIvarsNow = 0;
  for (const cls of fields.classes.values()) totalIvarsNow += (cls.ivars || []).length;
  let cached = FIELD_TRIGRAM_INDEX_CACHE.get(fields);
  if (cached && cached.size === fields.classes.size && cached.totalIvars === totalIvarsNow && cached.fieldCount === fields.fieldCount) {
    return cached;
  }
  const trigrams = new Map();
  const alwaysInclude = [];
  for (const cls of fields.classes.values()) {
    const ivars = cls.ivars || [];
    const hasCxx = cls.source === 'cxx' || ivars.some((iv) => iv && iv.source === 'cxx');
    if (hasCxx) {
      alwaysInclude.push(cls);
      continue;
    }
    addWordTrigrams(trigrams, cls.name, cls);
    for (let i = 0; i < ivars.length; i++) {
      const iv = ivars[i];
      if (iv?.name) addWordTrigrams(trigrams, iv.name, cls);
      if (iv?.property?.name) addWordTrigrams(trigrams, iv.property.name, cls);
    }
  }
  cached = { size: fields.classes.size, totalIvars: totalIvarsNow, fieldCount: fields.fieldCount, trigrams, alwaysInclude };
  FIELD_TRIGRAM_INDEX_CACHE.set(fields, cached);
  return cached;
}

function selectCandidateClassesForGoal(goal, fields, categoryOf) {
  if (!goal || goal.isPreset || (goal.id && goal.id !== 'free') || (categoryOf && categoryOf.size > 0)) return null;
  if ((Array.isArray(goal.strong) && goal.strong.length > 0) || (Array.isArray(goal.weak) && goal.weak.length > 0)) return null;
  const toks = goalAsciiPrefilterTokens(goal);
  if (!toks || toks.length === 0) return null;
  // Require every token to be >= 3 chars and not a 3-char -y / 5-char -ies stem (dry/dries, try/tries)
  for (let i = 0; i < toks.length; i++) {
    const tk = toks[i];
    if (tk.length < 3) return null;
    if ((tk.length === 3 && tk.endsWith('y')) || (tk.length === 5 && tk.endsWith('ies'))) return null;
  }
  const idx = getFieldTrigramIndex(fields);
  if (!idx) return null;
  const selected = new Set(idx.alwaysInclude);
  for (let i = 0; i < toks.length; i++) {
    const tri = toks[i].slice(0, 3);
    const bucket = idx.trigrams.get(tri);
    if (bucket) {
      for (const cls of bucket) selected.add(cls);
    }
  }
  return { classes: selected, totalIvars: idx.totalIvars };
}

const STRING_SEARCH_CACHE = new WeakMap();

function getPreparedStrings(strings) {
  let cached = STRING_SEARCH_CACHE.get(strings);
  if (cached) return cached;
  const prepared = [];
  const trigrams = new Map();
  const longIndices = [];
  for (let i = 0; i < strings.length; i++) {
    const item = strings[i];
    if (!item || typeof item.text !== 'string' || item.text.length < 2) continue;
    const lower = item.text.toLowerCase();
    const idx = prepared.length;
    prepared.push({ s: item, lower });
    const maxStart = lower.length - 2;
    if (maxStart > 128) longIndices.push(idx);
    const limit = Math.min(maxStart, 128);
    if (limit > 0) {
      const seen = new Set();
      for (let j = 0; j < limit; j++) {
        const c0 = lower.charCodeAt(j);
        const c1 = lower.charCodeAt(j + 1);
        const c2 = lower.charCodeAt(j + 2);
        if (
          ((c0 >= 97 && c0 <= 122) || (c0 >= 48 && c0 <= 57)) &&
          ((c1 >= 97 && c1 <= 122) || (c1 >= 48 && c1 <= 57)) &&
          ((c2 >= 97 && c2 <= 122) || (c2 >= 48 && c2 <= 57))
        ) {
          const tri = lower.slice(j, j + 3);
          if (seen.has(tri)) continue;
          seen.add(tri);
          let arr = trigrams.get(tri);
          if (!arr) { arr = []; trigrams.set(tri, arr); }
          arr.push(idx);
        }
      }
    }
  }
  cached = { prepared, trigrams, longIndices };
  STRING_SEARCH_CACHE.set(strings, cached);
  return cached;
}

function goalAsciiPrefilterTokens(goal) {
  if (!goal) return null;
  const toks = new Set();
  const addFrom = (str) => {
    if (typeof str !== 'string') return true;
    if (/[^\x00-\x7f]/.test(str)) return false;
    const norm = normalizeFieldName(str);
    for (const w of norm.split(' ')) {
      if (w.length >= 2 && /^[a-z0-9]+$/.test(w)) toks.add(w);
    }
    return true;
  };
  if (goal.text && !addFrom(goal.text)) return null;
  if (Array.isArray(goal.words)) {
    for (const w of goal.words) {
      const lw = String(w || '').toLowerCase();
      if (lw.length >= 2 && /^[a-z0-9]+$/.test(lw)) toks.add(lw);
      else return null; // non-ASCII term: do not prefilter
    }
  }
  if (Array.isArray(goal.terms)) {
    for (const t of goal.terms) {
      const lw = String(t?.word || t || '').toLowerCase();
      if (lw.length >= 2 && /^[a-z0-9]+$/.test(lw)) toks.add(lw);
      else if (lw.length > 0 && /[^a-z0-9 _-]/.test(lw)) return null;
    }
  }
  if (Array.isArray(goal.extraTerms)) {
    for (const t of goal.extraTerms) {
      const lw = String(t?.word || t || '').toLowerCase();
      if (lw.length >= 2 && /^[a-z0-9]+$/.test(lw)) toks.add(lw);
      else if (lw.length > 0 && /[^a-z0-9 _-]/.test(lw)) return null;
    }
  }
  return toks.size > 0 && toks.size <= 12 ? [...toks] : null;
}

export function classesReferencingGoalStrings(goal, opts) {
  const out = new Map();
  /** @type {any} */ const o = opts || {};
  const { program, fields, strings } = o;
  if (!program || !fields) return out;

  const auto = lookupForAutoGoal(goal);
  const matched = [];
  if (auto) {
    const list = Array.isArray(o.matchedStrings) ? o.matchedStrings
      : (strings || []).map(s => ({...s,score:auto.text(s.text)?.score || 0}));
    matched.push(...autoClassLabels(list));
  } else if (Array.isArray(o.matchedStrings)) {
    for (let i = 0; i < o.matchedStrings.length; i++) {
      const ms = o.matchedStrings[i];
      if (ms && ms.score >= 0.5) matched.push({ s: ms, m: ms });
    }
  } else {
    if (!strings || !strings.length) return out;
    const preTokens = goalAsciiPrefilterTokens(goal);
    if (preTokens) {
      const { prepared, trigrams, longIndices } = getPreparedStrings(strings);
      const tLen = preTokens.length;
      const allSafeTrigram = preTokens.every(
        (t) => t.length >= 3 && !(t.length === 3 && t.endsWith('y')) && !(t.length === 5 && t.endsWith('ies'))
      );
      if (allSafeTrigram) {
        const candIdx = new Set(longIndices);
        for (let j = 0; j < tLen; j++) {
          const arr = trigrams.get(preTokens[j].slice(0, 3));
          if (arr) {
            for (let k = 0; k < arr.length; k++) candIdx.add(arr[k]);
          }
        }
        for (const i of candIdx) {
          const entry = prepared[i];
          let hit = false;
          for (let j = 0; j < tLen; j++) {
            if (entry.lower.includes(preTokens[j])) { hit = true; break; }
          }
          if (!hit) continue;
          const m = matchText(goal, entry.s.text);
          if (m && m.score >= 0.5) matched.push({ s: entry.s, m });
        }
      } else {
        for (let i = 0; i < prepared.length; i++) {
          const entry = prepared[i];
          let hit = false;
          for (let j = 0; j < tLen; j++) {
            if (entry.lower.includes(preTokens[j])) { hit = true; break; }
          }
          if (!hit) continue;
          const m = matchText(goal, entry.s.text);
          if (m && m.score >= 0.5) matched.push({ s: entry.s, m });
        }
      }
    } else {
      for (const s of strings) {
        const m = matchText(goal, s.text);
        if (m && m.score >= 0.5) matched.push({ s, m });
      }
    }
  }
  if (!auto) matched.sort((a, b) => b.m.score - a.m.score);

  const selected = auto ? matched : matched.slice(0, 120);
  const spans = auto ? referenceSpans(selected.map(item => item.s)) : null;
  for (const [i,{s}] of selected.entries()) {
    const bytes = spans ? spans[i] : Number.isSafeInteger(s.byteLength) && s.byteLength > 0
      ? s.byteLength
      : utf8ByteLength(s.text);
    const span = BigInt(spans ? bytes : Math.max(1, Math.min(bytes, 256)));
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
export function buildClassContext(cls, goal, categoryOf, classStringHits, vendors, precomputedSiblings = null, isPeripheralOwner = createPeripheralOwnerCheck(goal)) {
  const cxx = cls.source === 'cxx';
  const info = cxx ? null : (categoryOf ? categoryOf.get(cls.name) || null : null);
  const wanted = goal && Object.hasOwn(GOAL_TO_CATEGORY, goal.id) ? GOAL_TO_CATEGORY[goal.id] : [];
  const nameHit = cxx && cls.classIdentity && cls.classIdentity.kind !== 'named'
    ? null
    : matchText(goal, cls.name);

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
    peripheralPurposeScope: isPeripheralOwner(cls.name),
  };
}

/**
 * ivar 名と property 名の matchField 結果を統合し、一次一致と D11 一致段を決定する。
 *
 * 優先順位（非プリセット時）:
 *   askedSpelling > askedNormalized > (ivar 優先)
 *
 * @returns {{
 *   primaryNameHit: any|null,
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
 * @returns {{ getter: any|null, setter: any|null }}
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
 * @param {any} goal
 * @param {{
 *   fields?: object, cxxFields?: object, cxxMembers?: object|Array,
 *   swiftFields?: object, swiftModel?: object,
 *   program?: any, strings?: Array, matchedStrings?: Array, map?: any
 * }} opts
 * @returns {{
 *   fields: any|null,
 *   universe: number,
 *   raw: Array<any>,
 * }}
 */
export function collectFieldCandidates(goal, opts) {
  /** @type {any} */ const o = opts || {};
  const swiftSources = [
    o.swiftModel,
    o.swiftFields,
    o.fields?.swiftModel,
    o.fields?.swiftClasses,
    o.fields?.swiftFields,
  ].filter(Boolean);
  /** @type {any} */ (swiftSources).__multiSource = true;

  const cxxMemberSources = [
    o.cxxMembers,
    o.fields?.cxxMembers,
  ].filter(Boolean);
  /** @type {any} */ (cxxMemberSources).__multiSource = true;

  const fields = composeCandidateFields(
    o.fields,
    o.cxxFields,
    swiftSources.length ? swiftSources : null,
    cxxMemberSources.length ? cxxMemberSources : null,
  );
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
  const lookup = lookupForAutoGoal(goal);
  if (lookup) {
    const categories = GOAL_TO_CATEGORY[goal.id] || [];
    return autoFieldCandidates(goal, fields, lookup, categoryOf, categories, classStringHits,
      isCxxMemberField, adaptedCxxMembers);
  }
  const vendors = vendorsOf(fields);
  const isPeripheralOwner = createPeripheralOwnerCheck(goal);

  const indexedSelection = selectCandidateClassesForGoal(goal, fields, categoryOf);
  let universe = indexedSelection ? indexedSelection.totalIvars : 0;
  const countUniverseInLoop = !indexedSelection;
  const iterClasses = indexedSelection ? indexedSelection.classes : fields.classes.values();
  const raw = [];
  for (const cls of iterClasses) {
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

    if (!clsCxx && siblings === 0) {
      const info = categoryOf ? categoryOf.get(cls.name) || null : null;
      const wanted = goal && Object.hasOwn(GOAL_TO_CATEGORY, goal.id) ? GOAL_TO_CATEGORY[goal.id] : [];
      const catHit = !!(info && wanted.includes(info.category));
      if (!catHit && !matchText(goal, cls.name)) {
        if (countUniverseInLoop) universe += ivars.length;
        continue;
      }
    }
    const ctx = buildClassContext(cls, goal, categoryOf, classStringHits, vendors, siblings, isPeripheralOwner);
    for (let i = 0; i < ivars.length; i++) {
      const iv = ivars[i];
      if (countUniverseInLoop) universe++;
      const canonicalCxx = isCxxMemberField(iv, cls);
      const isAdaptedCxx = !canonicalCxx && (
        adaptedCxxMembers.has(iv) ||
        (clsCxx && (iv.source === 'cxx' || iv.source == null))
      );
      if (!canonicalCxx && !isAdaptedCxx && (clsCxx || iv.source === 'cxx')) continue;
      const cxx = canonicalCxx;
      const swift = !canonicalCxx && !isAdaptedCxx && (cls.source === 'swift' || iv.source === 'swift');
      const source = (canonicalCxx || isAdaptedCxx) ? 'cxx' : (swift ? 'swift' : 'objc');
      const { nameHit, propHit } = perIvar[i];
      const fit = typeFits(goal, iv.type);
      if (!canonicalCxx && fit === 'conflict' && !nameHit && !propHit) continue;
      if (!canonicalCxx && !nameHit && !propHit && !ctx.categoryHit && !ctx.nameHit) continue;

      const nameMatch = classifyFieldNameMatch(goal, iv, nameHit, propHit);
      const accessors = findAccessors(cls, iv);
      const key = canonicalCxx
        ? iv.key
        : (isAdaptedCxx
          ? (iv.key || `cxx:${cls.name}#${iv.offset ?? i}#${iv.name}`)
          : (swift
            ? (iv.key || `swift:${cls.name}#${iv.offset ?? i}#${iv.name}`)
            : `${cls.name}#${iv.offset}#${iv.name}`));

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
 * @param {any[]} candidates
 * @param {number} universe
 * @param {{ maxLexicalRescue?: number, autoWasm?: boolean }} [opts]
 * @returns {{
 *   candidates: Array<any>,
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
  // Automatic presets contain vocabulary hits only. Typed-spelling and
  // free-query rescue lanes do not apply to a preset's native selection.
  if (opts.autoWasm) return {
    candidates:list.slice(), byNameCount:0, bySpellingCount:0, askedCount:0,
    lexicalRescueCount:0, structuralCount:0, narrowed:false, priorCount:universe,
  };
  const maxLexicalRescue = Number.isSafeInteger(opts.maxLexicalRescue) && opts.maxLexicalRescue >= 0
    ? opts.maxLexicalRescue
    : MAX_LEXICAL_RESCUE;

  const byName = list.filter((c) => c.askedByName);
  const bySpellingCount = byName.filter((c) => c.askedBySpelling).length;
  let asked;
  let lexicalRescueCount = 0;

  /**
   * 候補が持つ負の証拠（lr < 1）の積（(0, 1]、負の証拠なし = 1）を返す。
   * 値が小さいほど強い負の証拠（type-conflict / third-party-class / 複数重複）を持つ。
   * @param {any} c
   * @returns {number}
   */
  const negativeEvidenceProduct = (c) => {
    if (!Array.isArray(c.evidence)) return 1;
    let prod = 1;
    for (const e of c.evidence) {
      if (!e) continue;
      if (typeof e.lr === 'number' && Number.isFinite(e.lr) && e.lr > 0 && e.lr < 1) {
        prod *= e.lr;
      } else if (e.code === 'third-party-class') {
        prod *= 0.01;
      } else if (e.code === 'type-conflict') {
        prod *= 0.06;
      } else if (e.code === 'library-prefix-class') {
        prod *= 0.12;
      }
    }
    return prod;
  };
  /**
   * 強い一致段（spelling > normalized、sequence > words、pluralSequence > pluralWords）が存在するとき、
   * 弱い段の候補を recallLane へ移す。ただし強い段の最良候補より負の証拠が少ない（negativeEvidenceProduct が大きい）
   * 弱い段候補は降格せず logOdds の競合に委ねる（negativeEvidenceProduct × matchTier の半順序）。
   * @param {Array<any>} pool
   * @param {(c: any) => boolean} isStronger
   */
  const demoteWeakerTier = (pool, isStronger) => {
    const stronger = pool.filter(isStronger);
    if (!stronger.length || stronger.length === pool.length) return;
    let bestStrongerNeg = 0;
    for (const c of stronger) {
      const p = negativeEvidenceProduct(c);
      if (p > bestStrongerNeg) bestStrongerNeg = p;
    }
    for (const c of pool) {
      if (!isStronger(c) && bestStrongerNeg >= negativeEvidenceProduct(c)) {
        c.recallLane = true;
      }
    }
  };

  if (byName.length) {
    demoteWeakerTier(byName, (c) => !!c.askedBySpelling);
    demoteWeakerTier(byName, (c) => !!c.askedByIvarSpelling);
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
    if (asked.length) {
      demoteWeakerTier(asked, (c) => !!c.askedBySequence);
    } else {
      asked = list.filter((/** @type {any} */ c) => c.askedByPlural);
      if (asked.length) {
        demoteWeakerTier(asked, (c) => !!c.askedByPluralSequence);
      }
    }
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
