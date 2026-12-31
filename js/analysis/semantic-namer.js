/**
 * Evidence-card aggregator and semantic function namer (Track T4).
 *
 * Pure zero-dependency ES module. Aggregates per-function evidence from:
 * - Tier 1 class ownership (`unifiedMetadata`, `cxxRtti`, `xrefLinks`)
 * - Virtual folder hierarchy (`virtualTree`)
 * - Function-local and sibling-method strings (`stringsByFunc`)
 * - API calls (`apisByFunc`)
 * - Crypto types / hints (`cryptoHints`, class/string/API crypto markers)
 * - State mutation / singleton writes (`rmw`, `x86Rmw`, `xrefLinks` tags)
 * - Callgraph caller owners (`callgraph`)
 *
 * Produces human-understandable "target + purpose" Japanese labels (`labelJa`),
 * English identifiers (`nameEn`), grounded `reasons`, and calibrated confidence
 * (`high` | `medium` | `low`), never above the weakest part of the name. Never fabricates names when evidence is missing.
 */

const DEFAULT_MAX_FUNCTIONS = 250_000;
const MAX_OWN_STRINGS = 16;
const MAX_SIBLING_STRINGS = 12;
const MAX_CLASS_STRING_POOL = 24;
const MAX_API_CALLS = 16;
const MAX_CRYPTO_TYPES = 12;
const MAX_CALLER_OWNERS = 8;
const MAX_CALLERS_PER_CALLEE = 32;

const HEX_VA_RE = /^0[xX][0-9a-fA-F]+$/;
const DEC_VA_RE = /^[0-9]+$/;

const LOW_CONFIDENCE_LABEL_JA = '役割未確定の処理';
const EMPTY_ARR = Object.freeze([]);

function binarySearchBigInt(sortedArr, target) {
  let lo = 0;
  let hi = sortedArr.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const v = sortedArr[mid];
    if (v === target) return true;
    if (v < target) lo = mid + 1;
    else hi = mid - 1;
  }
  return false;
}

const MAP_PROTO_HAS = Map.prototype.has;
const MAP_PROTO_SIZE_GET = Object.getOwnPropertyDescriptor(Map.prototype, 'size').get;

function makeTier1HasFn(tier1Map) {
  if (tier1Map === null) return null;
  if (
    tier1Map instanceof Map
    && tier1Map._backing instanceof Map
    && tier1Map._deleted === null
    && tier1Map._initialBackingCount === tier1Map._backing.size
  ) {
    const backing = tier1Map._backing;
    return (k) => MAP_PROTO_HAS.call(tier1Map, k) || (!/** @type {any} */ (tier1Map)._deleted?.has(k) && backing.has(k));
  }
  return (k) => tier1Map.has(k);
}

class LazySemanticNameMap extends Map {
  constructor(emptyEvidence, defaultLowNaming) {
    super();
    this._emptyEvidence = emptyEvidence;
    this._defaultLowNaming = defaultLowNaming;
    this._unclassifiedAddrs = null;
    this._tier1Source = null;
    this._tier1CardBuilder = null;
    this._tier1LazyCount = 0;
    this._initialSuperKeys = null;
    this._tombstones = null;
    this._excludedLazy = null;
  }
  _superHas(key) {
    return super.has(key);
  }
  _superSet(key, value) {
    return super.set(key, value);
  }
  get _superSize() {
    return super.size;
  }
  _attachUnclassified(rawAddrs, maxCount = Infinity) {
    if (!Array.isArray(rawAddrs) || rawAddrs.length === 0 || maxCount <= 0) {
      this._unclassifiedAddrs = null;
      return 0;
    }
    let strictlyAsc = true;
    let hasOverlap = false;
    let prev = -1n;
    const tier1Has = makeTier1HasFn(this._tier1Source);
    const hasSuper = super.size > 0;
    let filtered = null;
    for (let i = 0; i < rawAddrs.length; i++) {
      const va = rawAddrs[i];
      if (typeof va !== 'bigint' || va <= prev) {
        strictlyAsc = false;
        filtered = null;
        break;
      }
      const overlaps = (hasSuper && MAP_PROTO_HAS.call(this, va)) || (tier1Has !== null && tier1Has(va));
      if (overlaps) {
        if (!hasOverlap) {
          hasOverlap = true;
          filtered = i > 0 ? rawAddrs.slice(0, Math.min(i, maxCount)) : [];
        }
      } else if (hasOverlap && filtered.length < maxCount) {
        filtered.push(va);
      }
      prev = va;
    }
    if (strictlyAsc && !hasOverlap) {
      const slice = rawAddrs.length <= maxCount ? rawAddrs : rawAddrs.slice(0, maxCount);
      this._unclassifiedAddrs = slice.length > 0 ? slice : null;
      return slice.length;
    }
    if (!strictlyAsc) {
      filtered = [];
      for (let i = 0; i < rawAddrs.length; i++) {
        const va = rawAddrs[i];
        if (typeof va !== 'bigint' || va < 0n) continue;
        if ((hasSuper && MAP_PROTO_HAS.call(this, va)) || (tier1Has !== null && tier1Has(va))) continue;
        filtered.push(va);
      }
    }
    if (!strictlyAsc) {
      filtered.sort((a, b) => (a < b ? -1 : (a > b ? 1 : 0)));
      let w = 0;
      for (let r = 0; r < filtered.length; r++) {
        if (w === 0 || filtered[r] !== filtered[w - 1]) {
          filtered[w++] = filtered[r];
          if (w >= maxCount) break;
        }
      }
      filtered.length = w;
    }
    this._unclassifiedAddrs = filtered.length > 0 ? filtered : null;
    return filtered.length;
  }
  _attachLazyTier1(tier1SourceMap, cardBuilder, lazyCount) {
    this._tier1Source = tier1SourceMap;
    this._tier1CardBuilder = cardBuilder;
    this._tier1LazyCount = lazyCount;
    if (super.size > 0 && tier1SourceMap !== null) {
      const tier1Has = makeTier1HasFn(tier1SourceMap);
      let overlap = null;
      for (const k of super.keys()) {
        if (tier1Has(k)) {
          if (overlap === null) overlap = new Set();
          overlap.add(k);
        }
      }
      this._initialSuperKeys = overlap;
    } else {
      this._initialSuperKeys = null;
    }
  }
  _attachLazyRtti(rttiByFunc, cardBuilder, lazyCount) {
    this._attachLazyTier1(rttiByFunc, cardBuilder, lazyCount);
  }
  _wasCountedInLazy(key) {
    if (
      this._tier1Source !== null
      && this._tier1Source.has(key)
      && (this._initialSuperKeys === null || !this._initialSuperKeys.has(key))
    ) {
      return true;
    }
    return this._unclassifiedAddrs !== null
      && typeof key === 'bigint'
      && binarySearchBigInt(this._unclassifiedAddrs, key);
  }
  _isLazyPresent(key) {
    if (this._tombstones !== null && this._tombstones.has(key)) return false;
    if (this._tier1Source !== null && this._tier1Source.has(key)) return true;
    return this._unclassifiedAddrs !== null
      && typeof key === 'bigint'
      && binarySearchBigInt(this._unclassifiedAddrs, key);
  }
  get size() {
    const excludedCount = this._excludedLazy ? this._excludedLazy.size : 0;
    return super.size
      + this._tier1LazyCount
      + (this._unclassifiedAddrs ? this._unclassifiedAddrs.length : 0)
      - excludedCount;
  }
  has(key) {
    if (super.has(key)) return true;
    return this._isLazyPresent(key);
  }
  get(key) {
    const v = super.get(key);
    if (v !== undefined || super.has(key)) return v;
    if (this._tombstones !== null && this._tombstones.has(key)) return undefined;
    if (this._tier1Source !== null) {
      const ref = this._tier1Source.get(key);
      if (ref !== undefined) return this._tier1CardBuilder(key, ref);
    }
    if (
      this._unclassifiedAddrs !== null
      && typeof key === 'bigint'
      && binarySearchBigInt(this._unclassifiedAddrs, key)
    ) {
      return new SemanticCard(key, null, 'Unclassified', null, this._emptyEvidence, this._defaultLowNaming);
    }
    return undefined;
  }
  set(key, value) {
    if (this._tombstones !== null) this._tombstones.delete(key);
    if (this._wasCountedInLazy(key)) {
      if (this._excludedLazy === null) this._excludedLazy = new Set();
      this._excludedLazy.add(key);
    }
    return super.set(key, value);
  }
  delete(key) {
    const hadSuper = super.delete(key);
    const countedLazy = this._wasCountedInLazy(key);
    const inTier1 = this._tier1Source !== null && this._tier1Source.has(key);
    if (countedLazy) {
      const alreadyTombstoned = this._tombstones !== null && this._tombstones.has(key);
      if (!hadSuper && alreadyTombstoned) return false;
      if (this._tombstones === null) this._tombstones = new Set();
      this._tombstones.add(key);
      if (this._excludedLazy === null) this._excludedLazy = new Set();
      this._excludedLazy.add(key);
      return true;
    }
    if (hadSuper) {
      if (inTier1) {
        if (this._tombstones === null) this._tombstones = new Set();
        this._tombstones.add(key);
      }
      return true;
    }
    return false;
  }
  clear() {
    super.clear();
    this._unclassifiedAddrs = null;
    this._tier1Source = null;
    this._tier1CardBuilder = null;
    this._tier1LazyCount = 0;
    this._initialSuperKeys = null;
    this._tombstones = null;
    this._excludedLazy = null;
  }
  *keys() {
    yield* super.keys();
    if (this._tier1Source !== null) {
      const tombstones = this._tombstones;
      for (const va of this._tier1Source.keys()) {
        if (!super.has(va) && (tombstones === null || !tombstones.has(va))) yield va;
      }
    }
    if (this._unclassifiedAddrs) {
      const tombstones = this._tombstones;
      for (let i = 0; i < this._unclassifiedAddrs.length; i++) {
        const va = this._unclassifiedAddrs[i];
        if (!super.has(va) && (tombstones === null || !tombstones.has(va))) yield va;
      }
    }
  }
  *values() {
    yield* super.values();
    if (this._tier1Source !== null) {
      const tombstones = this._tombstones;
      const builder = this._tier1CardBuilder;
      for (const [va, ref] of this._tier1Source.entries()) {
        if (!super.has(va) && (tombstones === null || !tombstones.has(va))) yield builder(va, ref);
      }
    }
    if (this._unclassifiedAddrs) {
      const tombstones = this._tombstones;
      for (let i = 0; i < this._unclassifiedAddrs.length; i++) {
        const va = this._unclassifiedAddrs[i];
        if (!super.has(va) && (tombstones === null || !tombstones.has(va))) {
          yield new SemanticCard(va, null, 'Unclassified', null, this._emptyEvidence, this._defaultLowNaming);
        }
      }
    }
  }
  *entries() {
    yield* super.entries();
    if (this._tier1Source !== null) {
      const tombstones = this._tombstones;
      const builder = this._tier1CardBuilder;
      for (const [va, ref] of this._tier1Source.entries()) {
        if (!super.has(va) && (tombstones === null || !tombstones.has(va))) yield [va, builder(va, ref)];
      }
    }
    if (this._unclassifiedAddrs) {
      const tombstones = this._tombstones;
      for (let i = 0; i < this._unclassifiedAddrs.length; i++) {
        const va = this._unclassifiedAddrs[i];
        if (!super.has(va) && (tombstones === null || !tombstones.has(va))) {
          yield [va, new SemanticCard(va, null, 'Unclassified', null, this._emptyEvidence, this._defaultLowNaming)];
        }
      }
    }
  }
  [Symbol.iterator]() {
    return this.entries();
  }
  forEach(cb, thisArg) {
    super.forEach(cb, thisArg);
    if (this._tier1Source !== null) {
      const tombstones = this._tombstones;
      const builder = this._tier1CardBuilder;
      for (const [va, ref] of this._tier1Source.entries()) {
        if (!super.has(va) && (tombstones === null || !tombstones.has(va))) {
          cb.call(thisArg, builder(va, ref), va, this);
        }
      }
    }
    if (this._unclassifiedAddrs) {
      const tombstones = this._tombstones;
      for (let i = 0; i < this._unclassifiedAddrs.length; i++) {
        const va = this._unclassifiedAddrs[i];
        if (!super.has(va) && (tombstones === null || !tombstones.has(va))) {
          cb.call(thisArg, new SemanticCard(va, null, 'Unclassified', null, this._emptyEvidence, this._defaultLowNaming), va, this);
        }
      }
    }
  }
}

// Keep the owner subject outside the serializable naming contract. Both
// the WASM and manual paths reuse a frozen naming object across an owner.
const namingSubjects = new WeakMap();
function rememberSubject(naming, subject, generic) {
  namingSubjects.set(naming, { ja: subject.ja, en: subject.en, generic });
  return naming;
}
// REG-NAME-NO-ACTION (tests/semantic-namer.test.mjs, tests/wasm-auto-tree.test.mjs):
// 48,000 functions of bainary-test were called processX (X の処理), which reads
// as a finding although only the class was known. Name the class itself, never
// the dictionary word for it, and say that the role is not known.
function genericNaming(subject, confidence, reasons, ownerClass = null) {
  const naming = ownerClass
    ? { labelJa: `${ownerClass} のメソッド（処理は未確定）`, nameEn: `methodOf${ownerIdentifier(ownerClass)}`, confidence, reasons }
    : { labelJa: `${subject.ja}に関わる処理（内容は未確定）`, nameEn: `relatedTo${subject.en}`, confidence, reasons };
  return rememberSubject(naming, subject, true);
}

// The last segment alone is not a name for A::open::$_0::lambda or Coin::Abstruct.
function ownerIdentifier(ownerClass) {
  const segs = splitTopLevelNamespace(ownerClass).map(stripTemplateArgs).filter(Boolean);
  const named = segs.filter(seg => !CLOSURE_SEGMENT_RE.test(seg));
  const parts = named.length ? named : segs;
  let first = parts.length - 1;
  while (first > 0 && (first === parts.length - 1 && named.length < segs.length
    || GENERIC_CLASS_SEGMENTS.has(parts[first].toLowerCase()))) first -= 1;
  return parts.slice(Math.max(0, first)).map(sanitizeEnIdentifier).join('_') || 'Target';
}

// REG-BODY-ACTION (tests/wasm-auto-tree.test.mjs). A load from a Coin
// object establishes a field read, not which field represents the balance.
const BODY_LABELS = new Map([
  ['condition-check', ['check', 'Conditions', '複数条件の確認']],
  ['getter', ['get', 'Field', 'フィールド取得', 'フィールドを読み出して返す']],
  ['setter', ['set', 'Field', 'フィールド設定', 'フィールドに書き込む']],
  ['field-add', ['addTo', 'Field', 'フィールド加算', '同じフィールドに引数を加算して書き戻す']],
  ['field-sub', ['subtractFrom', 'Field', 'フィールド減算', '同じフィールドから引数を減算して書き戻す']],
  ['ret-only', ['returnImmediately', null, '即時リターン', 'リターンのみ']],
  ['const-ret', ['returnConstant', null, '定数返却', '定数を返す']],
]);

// REG-RTTI-SLOT-NAME (tests/wasm-auto-tree.test.mjs). The generic
// processCoin label used to collapse every slot on Coin::Abstruct.
// Format the resolved slot on the individual card, never on the shared
// owner template. Preserve direct action evidence and confidence.
function displayVirtualName(naming, owner, slot, summary) {
  if (!Number.isSafeInteger(slot) || slot < 0) return naming;
  const subject = namingSubjects.get(naming);
  const body = BODY_LABELS.get(summary?.kind);
  const flowReasons = [];
  if (summary?.kind === 'condition-check') {
    if (summary.callWhen) flowReasons.push(summary.callWhen === 'equal'
      ? '比較した値が一致すると共通処理を呼び出す' : '比較した値が一致しないと共通処理を呼び出す');
    if (summary.depth) flowReasons.push(`判定結果の返却を最大${summary.depth}段先まで追跡`);
    // REG-FLOW-PROBE (wasm-rtti-xref-pipeline.test.mjs): 64 occupied
    // buckets exhaust a search even when the RTTI row count is in range.
    if (summary.undecided === 'vtable-probe-limit') flowReasons.push(
      `仮想関数表の探索回数が上限を超えたため、到達可能な間接呼び出し${summary.indirect}か所の照合は未完了`);
    else if (summary.undecided) flowReasons.push(
      `仮想関数表の行数が上限を超えたため、到達可能な間接呼び出し${summary.indirect}か所の呼び出し先は未確認`);
    else if (summary.indirect) flowReasons.push(
      `到達可能な間接呼び出し${summary.indirect}か所のうち、RTTI から共通処理の判定に結び付いたものは${summary.virtualSites}か所`);
    if (!subject && flowReasons.length) return { ...naming, reasons: [...naming.reasons, ...flowReasons] };
  }
  if (!subject || (!body && !subject.generic)) return naming;
  if (subject.owner !== owner) {
    const parts = splitTopLevelNamespace(owner).slice(-2).map(stripTemplateArgs);
    subject.owner = owner;
    subject.id = parts.length && parts.every(part => /^[A-Za-z_][A-Za-z_0-9]*$/.test(part))
      ? parts.join('_') : null;
    // Keep the concrete RTTI spelling when the dictionary groups classes
    // (e.g. Wallet and Cash both map to Currency).
    const index = parts.indexOf(subject.en);
    const target = index < 0 ? parts.length - 1 : index;
    subject.target = parts[target];
    subject.qualifier = parts.filter((_, i) => i !== target).join('_');
    subject.label = parts.includes(subject.ja) ? parts.join('::') : `${subject.ja}（${parts.join('::')}）`;
  }
  if (!subject.id) return naming;
  if (body) {
    const [verb, noun, action, description] = body;
    const reason = description ?? `${summary.predicates}個の判定関数の戻り値で分岐し、${summary.sites}か所で同じ関数の呼び出しを制御`;
    const qualifier = subject.qualifier ? `_${subject.qualifier}` : '';
    const stem = noun === null ? `${verb}_${subject.id}` : `${verb}${subject.target}${noun}${qualifier}`;
    return {
      labelJa: `${subject.label}の${action} #${slot}`,
      nameEn: `${stem}_v${slot}`,
      confidence: naming.confidence,
      reasons: [...naming.reasons, `関数本体: ${reason}（vtable スロット #${slot}）`, ...flowReasons],
    };
  }
  return {
    labelJa: `${subject.label}の仮想関数 #${slot}`,
    nameEn: `${subject.id}_vfunc_${slot}`,
    confidence: naming.confidence,
    reasons: [...naming.reasons, `vtable スロット #${slot}（処理内容は未確定）`],
  };
}

class SemanticCard {
  constructor(addr, ownerClass, folderPath, slotIndex, evidence, naming, slotOwner = null, bodies = null) {
    this.addr = addr;
    this.ownerClass = ownerClass;
    this.folderPath = folderPath;
    this.slotIndex = slotIndex;
    this.evidence = evidence;
    // REG-FLOW-WARNING (wasm-rtti-xref-pipeline.test.mjs): a 4100-byte
    // body has a warning but no condition summary. Keep its original name.
    const warning = bodies?.warnings?.get(addr);
    if (warning) this.conditionFlowWarning = warning;
    const body = bodies?.get(addr);
    const shown = ownerClass && ownerClass === slotOwner
      ? displayVirtualName(naming, ownerClass, slotIndex, body) : naming;
    this.naming = shown === naming && body?.kind === 'ret-only' ? RETURN_ONLY_NAMING : shown;
  }
}

// REG-RET-ONLY-NAME (tests/wasm-auto-tree.test.mjs): bainary-test 0x10056a320,
// -[AppController applicationWillTerminate:], is one `ret`. It was called
// saveAppController because a sibling method holds "/_TitleMst.save". A body
// without an action has no action name, whatever its neighbours do.
const RETURN_ONLY_NAMING = Object.freeze({ labelJa:'何もせずに戻る処理', nameEn:null, confidence:'low',
  reasons:Object.freeze(['関数本体: リターンのみ']) });

// REG-NAME-CLOSURE: EvolveWindow::open::$_0 was called "Obj0". A closure number
// identifies nothing; the function that contains the closure does.
const CLOSURE_SEGMENT_RE = /^(?:\$_\d+|lambda(?:#\d+)?)$/;

const GENERIC_CLASS_SEGMENTS = new Set([
  'game',
  'app',
  'core',
  'common',
  'system',
  'systems',
  'module',
  'modules',
  'service',
  'services',
  'manager',
  'mgr',
  'controller',
  'ctrl',
  'handler',
  'helper',
  'helpers',
  'util',
  'utils',
  'utility',
  'base',
  'abstract',
  'abstruct', // Intentional: common typo in real mobile binaries (e.g. Game::System::Coin::Abstruct)
  'interface',
  'iface',
  'impl',
  'detail',
  'internal',
  'private',
  'public',
  'default',
  'standard',
  'std',
  'objc',
  'roles',
  'root',
  'unclassified',
  'anonymous',
  'data',
  'model',
  'component',
  'object',
  'entity',
  'class',
  'type',
  'value',
  'info',
  'node',
  'itembase',
]);

const SUBJECT_PREFILTER_RE = /(?:coin|gem|diamond|crystal|jewel|stone|orb|gold|money|currency|wallet|cash|credit|stamina|energy|vitality|actionpoint|hp|health|hitpoint|life|mp|mana|magicpoint|damage|attack|atk|combat|weapon|skill|defense|def|armor|shield|score|point|exp|experience|level|rank|gacha|lottery|summon|loot|drop|reward|bonus|present|gift|shop|store|purchase|iap|billing|receipt|payment|product|item|inventory|bag|equip|deck|card|unit|character|chara|hero|quest|stage|mission|battle|dungeon|event|raid|arena|pvp|player|user|account|profile|member|save|storage|pref|cache|database|sqlite|archive|file|crypto|cipher|aes|sha|hmac|hash|key|token|auth|session|login|oauth|jwt|cheat|tamper|integrity|jailbreak|rootcheck|detect|guard|protect|network|http|socket|packet|request|response|api|server|sync|download|upload|audio|sound|bgm|voice|music|mixer|ui|view|window|dialog|popup|modal|button|menu|screen|hud|scene|canvas|render|ad|admob|applovin|ironsource|unityads|analytics|telemetry|tracking|firebase|adjust|appsflyer)/i;
const CRYPTO_PREFILTER_RE = /(?:crypto|aes|sha|hmac|md5|chacha|pbkdf|rsa|cccrypt|evp_|seckey|crc32|checksum|iv1,|cd1,)/i;

// REG-NAME-LOOSE-TOPIC (tests/wasm-auto-tree.test.mjs): bainary-test 0x100468ea8
// (SkillRhgr) counts a timer down and was updateCombatDamage with high
// confidence; battlecats ADJUserDefaults was savePlayer. The words of a `loose`
// row have other meanings in a class name (skill, store, user, session), so its
// topic is a guess and the name at most medium. loose_topics in auto_tree.cpp
// is the same set.
const SUBJECT_DICTIONARY = [
  { re: /\bcoin(?:s)?\b/i, ja: 'コイン', en: 'Coin' },
  { re: /\b(?:gem|gems|diamond|crystal|jewel|stone|orb)(?:s)?\b/i, ja: '課金石', en: 'Gem' },
  { re: /\b(?:gold|money|currency|wallet|cash|credit)(?:s)?\b/i, ja: '通貨', en: 'Currency' },
  { re: /\b(?:stamina|energy|vitality|actionpoint)\b/i, ja: 'スタミナ', en: 'Stamina' },
  { re: /\b(?:hp|health|hitpoint|life)\b/i, ja: '体力', en: 'Health' },
  { re: /\b(?:mp|mana|magicpoint)\b/i, ja: 'MP', en: 'Mana' },
  { re: /\b(?:damage|attack|atk|combat|weapon|skill)\b/i, ja: '戦闘・ダメージ', en: 'CombatDamage', loose: true },
  { re: /\b(?:defense|def|armor|shield)\b/i, ja: '防御ステータス', en: 'Defense', loose: true },
  { re: /\b(?:score|point|points|exp|experience|level|rank)\b/i, ja: 'スコア・成長値', en: 'Score', loose: true },
  { re: /\b(?:gacha|lottery|summon|loot|drop|reward|bonus|present|gift)\b/i, ja: 'ガチャ・報酬', en: 'Reward', loose: true },
  { re: /\b(?:shop|store|purchase|iap|billing|receipt|payment|product)\b/i, ja: '課金・ショップ', en: 'Purchase', loose: true },
  { re: /\b(?:item|inventory|bag|equip|equipment|deck|card|unit|character|chara|hero)\b/i, ja: 'アイテム・編成', en: 'Inventory', loose: true },
  { re: /\b(?:quest|stage|mission|battle|dungeon|event|raid|arena|pvp)\b/i, ja: 'クエスト・バトル', en: 'Battle', loose: true },
  { re: /\b(?:player|user|account|profile|member)\b/i, ja: 'プレイヤー情報', en: 'Player', loose: true },
  { re: /\b(?:save|savedata|storage|pref|prefs|preference|cache|database|sqlite|archive|file)\b/i, ja: 'セーブデータ', en: 'SaveData', loose: true },
  { re: /\b(?:crypto|cipher|aes|sha|hmac|hash|key|token|auth|session|login|oauth|jwt)\b/i, ja: '暗号・認証データ', en: 'CryptoAuth', loose: true },
  { re: /\b(?:cheat|anticheat|tamper|integrity|jailbreak|rootcheck|detect|guard|protect)\b/i, ja: '改ざん検知', en: 'Integrity', loose: true },
  { re: /\b(?:network|http|https|socket|packet|request|response|api|server|sync|download|upload)\b/i, ja: '通信データ', en: 'Network', loose: true },
  { re: /\b(?:audio|sound|bgm|voice|music|mixer)\b/i, ja: '音声', en: 'Audio' },
  { re: /\b(?:ui|view|window|dialog|popup|modal|button|menu|screen|hud|scene|canvas|render)\b/i, ja: '画面UI', en: 'UiView', loose: true },
  { re: /\b(?:ad|ads|admob|applovin|ironsource|unityads|analytics|telemetry|tracking|firebase|adjust|appsflyer)\b/i, ja: '広告・計測SDK', en: 'Analytics', loose: true },
];

const ROLE_FOLDER_SUBJECTS = new Map([
  ['network', { ja: '通信データ', en: 'Network' }],
  ['storage', { ja: '保存データ', en: 'Storage' }],
  ['ui', { ja: '画面UI', en: 'UiView' }],
  ['audio', { ja: '音声', en: 'Audio' }],
  ['crypto', { ja: '暗号データ', en: 'CryptoData' }],
  ['security', { ja: 'セキュリティ', en: 'Security' }],
  ['game', { ja: 'ゲーム状態', en: 'GameState' }],
]);

const CRYPTO_PATTERNS = [
  { re: /\bCrypto::[A-Za-z0-9_<>:]+/, extract: (m) => m[0] },
  { re: /\b(?:AES|aes)[_-]?(?:128|192|256)?(?:[_-]?(?:CBC|GCM|ECB|CTR))?\b/, label: 'AES' },
  { re: /\b(?:SHA[-_]?256|CC_SHA256)\b/i, label: 'SHA-256' },
  { re: /\b(?:SHA[-_]?512|CC_SHA512)\b/i, label: 'SHA-512' },
  { re: /\b(?:SHA[-_]?1|CC_SHA1)\b/i, label: 'SHA-1' },
  { re: /\b(?:HMAC|CCHmac)\b/i, label: 'HMAC' },
  { re: /\b(?:MD5|CC_MD5)\b/i, label: 'MD5' },
  { re: /\bChaCha20\b/i, label: 'ChaCha20' },
  { re: /\bPBKDF2\b/i, label: 'PBKDF2' },
  { re: /\bRSA\b/, label: 'RSA' },
  { re: /\b(?:CCCrypt|CCCryptor|EVP_Cipher|EVP_Encrypt|EVP_Decrypt|SecKey)\b/, extract: (m) => m[0] },
  { re: /\b(?:CRC32|checksum)\b/i, label: 'Checksum' },
  { re: /(?:^|[^A-Za-z0-9])iv1,|cd1,/, label: 'EncryptedValueFormat' },
];

const CRYPTO_NS_RE = /\bCrypto::[A-Za-z0-9_<>:]+/;
const DEFAULT_DATA_SUBJECT = Object.freeze({ ja: 'データ', en: 'Data', raw: null });

const ALL_PURPOSES_RE = /(?:archive|createfile|ofstream|suitename|preferences|forkey|contentsof|initwithcoder|contentsatpath|copymatching|iv1,|cd1,|ne$|verify|valid|check|integrity|tamper|mismatch|corrupt|invalid|signature|hmac|digest|save|store|persist|write|commit|serialize|encode|setobject|userdefaults|sqlite3_(?:exec|step|column)|fwrite|secitem(?:add|update)|keychain|load|read|restore|deserialize|decode|parse|fetch|getobject|objectforkey|fread|fopen|encrypt|decrypt|cipher|cccrypt|evp_|seckey|obfuscate|xor|crypto|https?:\/\/|nsurlsession|cfnetwork|urlrequest|post|socket|connect|recv|send|websocket|graphql|rest|endpoint|skpayment|purchase|receipt|billing|iap|buy|transaction|avaudio|audioqueue|openal|fmod|criatom|playsound|playbgm|volume|soundeffect|uiview|calayer|uibutton|reloaddata|setneedsdisplay|drawrect|render|layoutsubviews|showdialog|presentview|add|sub|spend|consume|deduct|grant|reward|update|modify|setvalue|increment|decrement|clamp)/i;

const VERIFY_RE = /(?:^|[^A-Za-z0-9])(?:iv1,|cd1,|ne$|verify|valid(?:ate|ation)?|check(?:sum)?|integrity|tamper|mismatch|corrupt|invalid|signature|hmac|digest)/i;
// REG-NAME-SAVE (tests/semantic-namer.test.mjs). bainary-test had 12,000 "save"
// names from a changed field, and battlecats 636 more from _objc_storeStrong or
// a dictionary's setObject:forKey:. Saving means data that outlives the process:
// a word of its own (save, not saver or saved), or a call that writes a file,
// the user defaults, the keychain or a database. archivedDataWithRootObject:,
// encodeWithCoder: and serialize only make bytes in memory.
const SAVE_RE = /(?:save|Save|SAVE)(?![a-z0-9])|save(?:data|file|game)|(?:persist|Persist)(?![a-z])|archiveRootObject|SecItem(?:Add|Update)|sqlite3_(?:step|exec)|fwrite|(?:^|[^A-Za-z0-9])_p?write(?![A-Za-z_])|writeTo(?:File|URL)|writeData:|createFileAtPath:|basic_ofstream|CFPreferencesSet|(?:^|[^A-Za-z:])set(?:Bool|Integer|Float|Double|URL):forKey:|(?:standardUserDefaults|initWithSuiteName:).*(?:set(?:Object|Value):forKey:|\$synchronize(?![A-Za-z:]))|UserDefault\d*set[A-Z][a-z]*ForKey/;
// REG-NAME-RUNTIME: _objc_msgSend is not "send", _objc_loadWeakRetained not
// "load", objectForKeyedSubscript: not "sub". Match whole words of a name.
const LOAD_RE = /(?:^|[^A-Za-z])(?:load|read|restore|deserialize|decode|parse|fetch)(?![a-z]|Weak)|[a-z](?:Load|Read|Restore|Deserialize|Decode|Parse|Fetch)(?![a-z])|fread|fopen|sqlite3_column|SecItemCopyMatching|unarchive|initWithCoder|(?:data|string|array|dictionary|init)WithContentsOf|contentsAtPath|(?:standardUserDefaults|initWithSuiteName:).*(?:object|string|bool|integer|float|double|array|dictionary|data|URL)ForKey:/;
const ENCRYPT_RE = /(?:encrypt|decrypt|cipher|cccrypt|evp_|seckey|obfuscate|deobfuscate|xor|crypto)/i;
const NETWORK_RE = /https?:\/\/|nsurlsession|(?:data|upload|download)taskwith|cfnetwork|urlrequest|sendrequest|sendsynchronous|sendasynchronous|websocket|graphql|endpoint|(?:^|[^a-z])(?:socket|connect|recv(?:from|msg)?|send(?:to|msg)?)(?![a-z])/i;
const PURCHASE_RE = /(?:skpayment|storekit|purchase|receipt|billing|(?:^|[^a-z])iap|buy|(?:payment|finish|completed|restored)transaction)/i;
const AUDIO_RE = /(?:avaudio|audioqueue|openal|fmod(?:_|::|ex|studio|system)|criatom|playsound|playbgm|volume|soundeffect)/i;
const UI_RE = /(?:uiview|uiviewcontroller|calayer|uibutton|reloaddata|setneedsdisplay|drawrect|render(?!er|ed)|layoutsubviews|showdialog|presentview)/i;
const MUTATE_RE = /(?:^|[^A-Za-z$])add(?![a-z])|(?:^|[^A-Za-z])(?:subtract|spend|consume|deduct|grant|update|modify|increment|decrement|clamp)(?![a-z])|[a-z](?:Subtract|Spend|Consume|Deduct|Grant|Update|Modify|Increment|Decrement|Clamp)(?![a-z])/;

const ACTION_PURCHASE = Object.freeze({ id: 'purchase', ja: '購入処理', enVerb: 'purchase' });
const ACTION_VERIFY = Object.freeze({ id: 'verify', ja: '検証', enVerb: 'verify' });
const ACTION_CRYPTO = Object.freeze({ id: 'crypto', ja: '暗号化・復号', enVerb: 'transformCrypto' });
const ACTION_SAVE = Object.freeze({ id: 'save', ja: '保存', enVerb: 'save' });
const ACTION_UPDATE_CLAMPED = Object.freeze({ id: 'update', ja: '上限付き更新', enVerb: 'update' });
const ACTION_UPDATE = Object.freeze({ id: 'update', ja: '値の更新', enVerb: 'update' });
const ACTION_LOAD = Object.freeze({ id: 'load', ja: '読み込み', enVerb: 'load' });
const ACTION_NETWORK = Object.freeze({ id: 'network', ja: '通信送受信', enVerb: 'syncNetwork' });
const ACTION_AUDIO = Object.freeze({ id: 'audio', ja: '音声制御', enVerb: 'controlAudio' });
const ACTION_UI = Object.freeze({ id: 'ui', ja: '画面表示更新', enVerb: 'updateUi' });

const SINGLETON_WRITE_TAGS = new Set([
  'global_singleton_write',
  'singleton_write',
  'state_write',
  'rmw_field',
  'rmw_write',
]);

// Above this size (about 1,000 instructions) a function has many jobs.
const LARGE_FUNCTION_KIB = 4;
// RmwHit::flags (arm64_insn_bits.hpp): the field only moves by one.
const UNIT_STEP = 16;
/** Sizes in KiB, at most 15, of the functions of at least one KiB. */
function functionSizes(intervals) {
  const sizes = new Map();
  // Nothing follows the last function, so its end may be the 0x1000 filled in
  // by the normalization. A size nobody measured must not count as large.
  const last = intervals.length - 1;
  for (let i = 0; i <= last; ++i) {
    const { start, end } = intervals[i];
    if (typeof end !== 'bigint' || end - start < 1024n || (i === last && end - start === 0x1000n)) continue;
    const kib = (end - start) >> 10n;
    sizes.set(start, kib > 15n ? 15 : Number(kib));
  }
  return sizes;
}

function toBigIntOrNull(value) {
  if (typeof value === 'bigint') return value >= 0n ? value : null;
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
  }
  if (typeof value === 'string') {
    const s = value.trim();
    if (!s) return null;
    if (!HEX_VA_RE.test(s) && !DEC_VA_RE.test(s)) return null;
    try {
      const b = BigInt(s);
      return b >= 0n ? b : null;
    } catch {
      return null;
    }
  }
  return null;
}

function nowMs() {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

function pushUniqueBounded(list, seen, value, maxLen) {
  if (list.length >= maxLen) return;
  if (typeof value !== 'string') return;
  const trimmed = value.trim();
  if (!trimmed || seen.has(trimmed)) return;
  seen.add(trimmed);
  list.push(trimmed);
}

function normalizeStringItems(raw) {
  if (raw == null) return [];
  if (Array.isArray(raw)) {
    const len = raw.length;
    if (len === 0) return [];
    if (len === 1 && typeof raw[0] === 'string') {
      const t = raw[0].trim();
      return t ? [t] : [];
    }
    const out = [];
    const seen = len > 4 ? new Set() : null;
    for (let i = 0; i < len && out.length < MAX_OWN_STRINGS; i += 1) {
      const item = raw[i];
      let s = null;
      if (typeof item === 'string') s = item;
      else if (item && typeof item === 'object') {
        s = typeof item.text === 'string'
          ? item.text
          : (typeof item.value === 'string' ? item.value : (typeof item.str === 'string' ? item.str : null));
      }
      if (s != null) {
        const trimmed = s.trim();
        if (!trimmed) continue;
        if (seen !== null) {
          if (seen.has(trimmed)) continue;
          seen.add(trimmed);
          out.push(trimmed);
        } else if (!out.includes(trimmed)) {
          out.push(trimmed);
        }
      }
    }
    return out;
  }
  const items = raw instanceof Set ? raw : [raw];
  const out = [];
  const seen = new Set();
  for (const item of items) {
    if (out.length >= MAX_OWN_STRINGS) break;
    let s = null;
    if (typeof item === 'string') s = item;
    else if (item && typeof item === 'object') {
      s = typeof item.text === 'string'
        ? item.text
        : (typeof item.value === 'string' ? item.value : (typeof item.str === 'string' ? item.str : null));
    }
    if (s != null) pushUniqueBounded(out, seen, s, MAX_OWN_STRINGS);
  }
  return out;
}

function normalizeApiItems(raw) {
  if (raw == null) return [];
  if (Array.isArray(raw)) {
    const len = raw.length;
    if (len === 0) return [];
    if (len === 1 && typeof raw[0] === 'string') {
      const t = raw[0].trim();
      return t ? [t] : [];
    }
    const out = [];
    const seen = len > 4 ? new Set() : null;
    for (let i = 0; i < len && out.length < MAX_API_CALLS; i += 1) {
      const item = raw[i];
      let s = null;
      if (typeof item === 'string') s = item;
      else if (item && typeof item === 'object') {
        s = typeof item.name === 'string'
          ? item.name
          : (typeof item.api === 'string' ? item.api : (typeof item.symbol === 'string' ? item.symbol : null));
      }
      if (s != null) {
        const trimmed = s.trim();
        if (!trimmed) continue;
        if (seen !== null) {
          if (seen.has(trimmed)) continue;
          seen.add(trimmed);
          out.push(trimmed);
        } else if (!out.includes(trimmed)) {
          out.push(trimmed);
        }
      }
    }
    return out;
  }
  const items = raw instanceof Set ? raw : [raw];
  const out = [];
  const seen = new Set();
  for (const item of items) {
    if (out.length >= MAX_API_CALLS) break;
    let s = null;
    if (typeof item === 'string') s = item;
    else if (item && typeof item === 'object') {
      s = typeof item.name === 'string'
        ? item.name
        : (typeof item.api === 'string' ? item.api : (typeof item.symbol === 'string' ? item.symbol : null));
    }
    if (s != null) pushUniqueBounded(out, seen, s, MAX_API_CALLS);
  }
  return out;
}

function isFastBigIntMap(input) {
  if (input instanceof Map && input._isBigIntKeyed === true) return true;
  if (!(input instanceof Map) || input.size === 0) return false;
  const first = input.keys().next();
  return !first.done && typeof first.value === 'bigint';
}

function normalizeFuncMap(input, valueTransform, allowDirectBigIntMap = false) {
  if (!input) return new Map();
  if (allowDirectBigIntMap && !valueTransform && isFastBigIntMap(input)) {
    return input;
  }
  const out = new Map();

  const ingest = (rawKey, rawVal) => {
    const va = typeof rawKey === 'bigint' ? (rawKey >= 0n ? rawKey : null) : toBigIntOrNull(rawKey);
    if (va == null) return;
    const val = valueTransform ? valueTransform(rawVal) : rawVal;
    if (val != null) out.set(va, val);
  };

  if (input instanceof Map) {
    for (const [k, v] of input.entries()) ingest(k, v);
  } else if (typeof input === 'object' && !Array.isArray(input)) {
    const keys = Object.keys(input);
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i];
      ingest(k, input[k]);
    }
  }
  return out;
}

// A native evidence batch consumes its input immediately. Keep ordinary
// BigInt Maps intact. Mixed keys still require conversion and last-write
// precedence (including 1n and "1" referring to the same function).
function nativeEvidenceInput(input) {
  if (input instanceof Map && Object.getPrototypeOf(input) === Map.prototype) {
    let direct = true;
    for (const key of input.keys()) {
      if (typeof key !== 'bigint' || key < 0n) { direct = false; break; }
    }
    if (direct) return input;
  }
  return normalizeFuncMap(input, v => v ?? []);
}

function normalizeFilteredXrefMap(rawXrefs, unifiedMethods, rttiByFunc) {
  const out = new Map();
  if (!rawXrefs || typeof rawXrefs !== 'object') return out;

  const hasUnified = unifiedMethods.size > 0;
  const hasRtti = rttiByFunc.size > 0;

  const ingest = (rawKey, val) => {
    if (!val || typeof val !== 'object') return;
    const va = typeof rawKey === 'bigint' ? (rawKey >= 0n ? rawKey : null) : toBigIntOrNull(rawKey);
    if (va == null) return;

    let hasWriteTag = false;
    if (Array.isArray(val.tags)) {
      for (let i = 0; i < val.tags.length; i += 1) {
        if (SINGLETON_WRITE_TAGS.has(val.tags[i])) {
          hasWriteTag = true;
          break;
        }
      }
    }
    if (hasWriteTag) {
      out.set(va, val);
      return;
    }

    const xCxx = val.cxxClass && typeof val.cxxClass === 'object' ? val.cxxClass : null;
    if (!xCxx) return;

    if (hasUnified && !xCxx.isShared && unifiedMethods._hasCompleteOwnerAndSlot?.(va)) return;
    const uRef = hasUnified ? unifiedMethods.get(va) : undefined;
    const rRef = hasRtti ? rttiByFunc.get(va) : undefined;
    const hasOwnerInTier1 = Boolean(
      (uRef && typeof uRef.className === 'string' && uRef.className)
      || (rRef && typeof rRef.primaryOwner === 'string' && rRef.primaryOwner),
    );
    const hasSlotInTier1 = Boolean(
      (typeof uRef?.slotIndex === 'number' && Number.isInteger(uRef.slotIndex))
      || (typeof rRef?.slotIndex === 'number' && Number.isInteger(rRef.slotIndex)),
    );
    const hasUnregisteredCxx = Boolean(
      (!hasOwnerInTier1 && typeof xCxx.primaryOwner === 'string' && xCxx.primaryOwner)
      || (!hasSlotInTier1 && typeof xCxx.slotIndex === 'number' && Number.isInteger(xCxx.slotIndex))
      || (xCxx.isShared && !uRef?.isShared && !rRef?.isShared),
    );
    if (hasUnregisteredCxx) {
      out.set(va, val);
    }
  };

  if (rawXrefs instanceof Map) {
    for (const [k, v] of rawXrefs.entries()) ingest(k, v);
  } else if (!Array.isArray(rawXrefs)) {
    const keys = Object.keys(rawXrefs);
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i];
      ingest(k, rawXrefs[k]);
    }
  }
  return out;
}

function normalizeFunctionsToIntervals(functions, native = null) {
  if (!functions) return [];

  // Zero-copy validation fast path for already-sorted BigInt `{ start, end }[]`.
  if (!native && Array.isArray(functions) && functions.length > 0) {
    let isCleanSorted = true;
    let prevStart = -1n;
    for (let i = 0; i < functions.length; i += 1) {
      const item = functions[i];
      if (
        !item || typeof item !== 'object'
        || typeof item.start !== 'bigint' || item.start < 0n || item.start <= prevStart
        || typeof item.end !== 'bigint' || item.end <= item.start
      ) {
        isCleanSorted = false;
        break;
      }
      prevStart = item.start;
    }
    if (isCleanSorted) return functions;
  }

  const byStart = new Map(), requests = [];

  const add = (rawStart, rawEnd, rawSize) => {
    const start = toBigIntOrNull(rawStart);
    if (start == null) return;
    if (native) {
      requests.push({ va: start, end: toBigIntOrNull(rawEnd), size: toBigIntOrNull(rawSize) });
      return;
    }
    let end = toBigIntOrNull(rawEnd);
    if (end == null || end <= start) {
      const sz = toBigIntOrNull(rawSize);
      end = (sz != null && sz > 0n) ? start + sz : null;
    }
    const existing = byStart.get(start);
    if (!existing) {
      byStart.set(start, { start, end });
    } else if (existing.end == null && end != null) {
      existing.end = end;
    }
  };

  const ingestList = (list) => {
    if (!list || typeof list.length !== 'number') return;
    for (let i = 0; i < list.length; i += 1) {
      const item = list[i];
      if (item == null) continue;
      if (typeof item === 'bigint' || typeof item === 'number' || typeof item === 'string') {
        add(item, null, null);
      } else if (typeof item === 'object') {
        add(item.start ?? item.va ?? item.addr ?? item.address, item.end, item.size);
      }
    }
  };

  if (Array.isArray(functions) || functions instanceof BigUint64Array || functions instanceof BigInt64Array) {
    ingestList(functions);
  } else if (typeof functions === 'object') {
    if (functions.symbols && typeof functions.symbols === 'object') {
      if (functions.symbols.funcs && typeof functions.symbols.funcs.length === 'number') {
        const funcs = functions.symbols.funcs;
        const ends = functions.symbols.funcEnds && functions.symbols.funcEnds.length === funcs.length
          ? functions.symbols.funcEnds
          : null;
        for (let i = 0; i < funcs.length; i += 1) {
          add(funcs[i], ends ? ends[i] : null, null);
        }
      }
    }
    if (functions.funcs && typeof functions.funcs.length === 'number') {
      const funcs = functions.funcs;
      const ends = functions.funcEnds && functions.funcEnds.length === funcs.length ? functions.funcEnds : null;
      for (let i = 0; i < funcs.length; i += 1) {
        add(funcs[i], ends ? ends[i] : null, null);
      }
    }
    if (Array.isArray(functions.functions)) {
      ingestList(functions.functions);
    } else if (typeof functions.functionList === 'function') {
      let functionListFallback = false;
      try {
        const list = functions.functionList(null, DEFAULT_MAX_FUNCTIONS);
        if (Array.isArray(list)) ingestList(list);
      } catch (error) {
        if (native && error?.code === 'AUTO_WASM_REQUIRED') throw error;
        functionListFallback = true;
      }
      if (functionListFallback && byStart.size === 0 && !requests.length) return [];
    }
  }

  if (native) return native.intervals(requests);
  if (byStart.size === 0) return [];
  const intervals = Array.from(byStart.values());
  intervals.sort((a, b) => (a.start < b.start ? -1 : (a.start > b.start ? 1 : 0)));

  for (let i = 0; i < intervals.length; i += 1) {
    const fn = intervals[i];
    if (fn.end == null || fn.end <= fn.start) {
      if (i + 1 < intervals.length) {
        fn.end = intervals[i + 1].start;
      } else {
        fn.end = fn.start + 0x1000n;
      }
    }
  }
  return intervals;
}

function findContainingFunctionStart(intervals, va) {
  if (!intervals.length || va == null) return null;
  let lo = 0;
  let hi = intervals.length - 1;
  let cand = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (intervals[mid].start <= va) {
      cand = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (cand < 0) return null;
  const fn = intervals[cand];
  return va < fn.end ? fn.start : null;
}

function ingestRmwHits(rmwSource, textVaBig, intervals, rmwByFunc) {
  if (!rmwSource) return;
  const hits = Array.isArray(rmwSource)
    ? rmwSource
    : (Array.isArray(rmwSource.hits) ? rmwSource.hits : []);
  if (!hits.length) return;

  for (let i = 0; i < hits.length; i += 1) {
    const hit = hits[i];
    // REG-NAME-UNIT-STEP: of 14,614 functions of bainary-test that write a
    // changed field back, 13,420 only count by one, nearly all of them the
    // references of a shared object. That is no evidence of a changed value.
    if (!hit || typeof hit !== 'object' || (hit.flags & UNIT_STEP)) continue;

    let fnVa = toBigIntOrNull(hit.fnVa ?? hit.addr ?? hit.funcVa);
    if (fnVa == null) {
      const offRaw = hit.loadOff ?? hit.storeOff ?? hit.arithOff;
      const offBig = toBigIntOrNull(offRaw);
      if (offBig == null) continue;
      const insnVa = textVaBig + offBig;
      fnVa = findContainingFunctionStart(intervals, insnVa);
    }
    if (fnVa == null) continue;

    let agg = rmwByFunc.get(fnVa);
    if (!agg) {
      agg = { count: 0, clamped: false, isFloat: false };
      rmwByFunc.set(fnVa, agg);
    }
    agg.count += 1;
    if (hit.clamped) agg.clamped = true;
    if (hit.isFloat) agg.isFloat = true;
  }
}

function ingestCryptoHints(cryptoHints, native = null) {
  const byFunc = new Map();
  if (!cryptoHints) return native ? native.evidenceLists(byFunc, false, true) : byFunc;

  const addType = (va, label) => {
    if (va == null || typeof label !== 'string') return;
    if (native) {
      if (!byFunc.has(va)) byFunc.set(va, []);
      byFunc.get(va).push(label);
      return;
    }
    const t = label.trim();
    if (!t) return;
    let list = byFunc.get(va);
    if (!list) {
      list = [];
      byFunc.set(va, list);
    }
    if (list.length < MAX_CRYPTO_TYPES && !list.includes(t)) {
      list.push(t);
    }
  };

  if (Array.isArray(cryptoHints)) {
    for (let i = 0; i < cryptoHints.length; i += 1) {
      const h = cryptoHints[i];
      if (!h || typeof h !== 'object') continue;
      const va = toBigIntOrNull(h.fnVa ?? h.addr ?? h.address ?? h.funcVa);
      const label = h.type ?? h.name ?? h.algo ?? h.id;
      addType(va, label);
    }
    return native ? native.evidenceLists(byFunc, false, true) : byFunc;
  }

  const mapSource = cryptoHints.byFunction ?? cryptoHints;
  const normalized = normalizeFuncMap(mapSource, (val) => {
    if (typeof val === 'string') return [val];
    if (Array.isArray(val) || val instanceof Set) {
      const out = [];
      for (const item of val) {
        if (typeof item === 'string') out.push(item);
        else if (item && typeof item === 'object') {
          const s = item.type ?? item.name ?? item.algo ?? item.id;
          if (typeof s === 'string') out.push(s);
        }
      }
      return out;
    }
    if (val && typeof val === 'object') {
      const s = val.type ?? val.name ?? val.algo ?? val.id;
      return typeof s === 'string' ? [s] : null;
    }
    return null;
  });

  if (native) return native.evidenceLists(normalized, false, true);
  for (const [va, list] of normalized.entries()) {
    for (let i = 0; i < list.length; i += 1) addType(va, list[i]);
  }
  return byFunc;
}

/**
 * Aggregate caller owners directly per callee (`Map<bigint, string[]>`, max 8).
 * For CSR callgraphs, skips all edges where `callerOwner == null` without allocating Sets.
 */
function buildCallerOwnersMap(callgraph, resolveOwnerQuick) {
  const callerOwnersByCallee = new Map();
  if (!callgraph || typeof callgraph !== 'object') return callerOwnersByCallee;

  const pushOwner = (calleeVa, owner) => {
    let owners = callerOwnersByCallee.get(calleeVa);
    if (!owners) {
      callerOwnersByCallee.set(calleeVa, [owner]);
    } else if (owners.length < MAX_CALLER_OWNERS && !owners.includes(owner)) {
      owners.push(owner);
    }
  };

  if (callgraph instanceof Map) {
    const callerCountByCallee = new Map();
    for (const [rawCaller, callees] of callgraph.entries()) {
      const callerVa = typeof rawCaller === 'bigint'
        ? (rawCaller >= 0n ? rawCaller : null)
        : toBigIntOrNull(rawCaller);
      if (callerVa == null || !callees) continue;
      if (!(Array.isArray(callees) || callees instanceof Set)) continue;
      const rawOwner = resolveOwnerQuick(callerVa);
      const owner = typeof rawOwner === 'string' ? rawOwner.trim() : '';
      const seenCallees = Array.isArray(callees) && callees.length > 1 ? new Set() : null;
      for (const rawCallee of callees) {
        const calleeVa = typeof rawCallee === 'bigint'
          ? (rawCallee >= 0n ? rawCallee : null)
          : toBigIntOrNull(rawCallee);
        if (calleeVa == null || calleeVa === callerVa) continue;
        if (seenCallees) {
          if (seenCallees.has(calleeVa)) continue;
          seenCallees.add(calleeVa);
        }
        const count = callerCountByCallee.get(calleeVa) || 0;
        if (count >= MAX_CALLERS_PER_CALLEE) continue;
        callerCountByCallee.set(calleeVa, count + 1);
        if (owner) {
          pushOwner(calleeVa, owner);
        }
      }
    }
    return callerOwnersByCallee;
  }

  const { nodes, edgeSrc, edgeDst } = callgraph;
  if (nodes && typeof nodes.length === 'number' && edgeSrc && edgeDst) {
    const nodeLen = nodes.length;
    const edgeLen = Math.min(edgeSrc.length, edgeDst.length);
    if (nodeLen === 0 || edgeLen === 0) return callerOwnersByCallee;
    const callerCount = new Uint8Array(nodeLen);
    const nodeOwners = new Array(nodeLen);
    for (let i = 0; i < edgeLen; i += 1) {
      const u = edgeSrc[i];
      const v = edgeDst[i];
      if (u < 0 || u >= nodeLen || v < 0 || v >= nodeLen || u === v) continue;
      if (callerCount[v] >= MAX_CALLERS_PER_CALLEE) continue;
      callerCount[v] += 1;
      let owner = nodeOwners[u];
      if (owner === undefined) {
        const rawU = nodes[u];
        const callerVa = typeof rawU === 'bigint' ? (rawU >= 0n ? rawU : null) : toBigIntOrNull(rawU);
        const resolved = callerVa != null ? resolveOwnerQuick(callerVa) : null;
        owner = (typeof resolved === 'string' && resolved.trim()) ? resolved.trim() : null;
        nodeOwners[u] = owner;
      }
      if (owner === null) continue;
      const rawV = nodes[v];
      const calleeVa = typeof rawV === 'bigint' ? (rawV >= 0n ? rawV : null) : toBigIntOrNull(rawV);
      if (calleeVa != null) {
        pushOwner(calleeVa, owner);
      }
    }
  }
  return callerOwnersByCallee;
}

function splitTopLevelNamespace(className) {
  if (typeof className !== 'string' || !className) return [];
  if (className.indexOf('<') < 0) {
    if (className.indexOf('::') >= 0) return className.split('::').filter(Boolean);
    if (className.indexOf('.') >= 0) return className.split('.').filter(Boolean);
    return [className];
  }
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < className.length; i += 1) {
    const ch = className[i];
    if (ch === '<') depth += 1;
    else if (ch === '>' && depth > 0) depth -= 1;
    else if (depth === 0 && ch === ':' && className[i + 1] === ':') {
      const seg = className.slice(start, i).trim();
      if (seg) parts.push(seg);
      i += 1;
      start = i + 1;
    }
  }
  const tail = className.slice(start).trim();
  if (tail) parts.push(tail);
  if (parts.length === 1 && parts[0].includes('.')) {
    return parts[0].split('.').map((s) => s.trim()).filter(Boolean);
  }
  return parts;
}

function stripTemplateArgs(segment) {
  const idx = segment.indexOf('<');
  return idx > 0 ? segment.slice(0, idx) : segment;
}

function sanitizeEnIdentifier(text) {
  const cleaned = String(text || '')
    .replace(/[^A-Za-z0-9]+/g, ' ')
    .trim();
  if (!cleaned) return 'Target';
  const words = cleaned.split(/\s+/);
  let out = '';
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i];
    if (!w) continue;
    out += w[0].toUpperCase() + w.slice(1);
  }
  if (/^[0-9]/.test(out)) out = `Obj${out}`;
  return out.slice(0, 40) || 'Target';
}

function extractSubject(ownerClass, folderPath, ownStrings, apiCalls, large = false) {
  if (ownerClass) {
    const segs = splitTopLevelNamespace(ownerClass).map(stripTemplateArgs).filter(Boolean);
    // Search from most specific (right) to outer (left) for a meaningful domain token.
    for (let i = segs.length - 1; i >= 0; i -= 1) {
      const seg = segs[i];
      const lower = seg.toLowerCase();
      if (GENERIC_CLASS_SEGMENTS.has(lower) || CLOSURE_SEGMENT_RE.test(seg)) continue;
      if (SUBJECT_PREFILTER_RE.test(seg)) {
        const tokenized = seg
          .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
          .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
          .replace(/[_-]+/g, ' ');
        for (let j = 0; j < SUBJECT_DICTIONARY.length; j += 1) {
          if (SUBJECT_DICTIONARY[j].re.test(tokenized)) {
            return { ja: SUBJECT_DICTIONARY[j].ja, en: SUBJECT_DICTIONARY[j].en, raw: seg, loose: SUBJECT_DICTIONARY[j].loose };
          }
        }
      }
      return { ja: seg, en: sanitizeEnIdentifier(seg), raw: seg };
    }
    // Fallback to last segment even if generic.
    if (segs.length > 0) {
      const last = segs[segs.length - 1];
      return { ja: last, en: sanitizeEnIdentifier(last), raw: last };
    }
  }

  // Tier 2 role folder check (e.g. "Roles/Network", "Roles/Crypto").
  if (typeof folderPath === 'string' && folderPath) {
    const parts = folderPath.split('/').filter(Boolean);
    for (let i = parts.length - 1; i >= 0; i -= 1) {
      const hit = ROLE_FOLDER_SUBJECTS.get(parts[i].toLowerCase());
      if (hit) return { ja: hit.ja, en: hit.en, raw: parts[i] };
    }
  }

  // Infer subject from ownStrings / apiCalls if Tier 2 / direct evidence exists.
  if (ownStrings.length > 0 || apiCalls.length > 0) {
    const combined = ownStrings.length > 0 && apiCalls.length > 0
      ? `${ownStrings.join(' ')} ${apiCalls.join(' ')}`
      : (ownStrings.length > 0 ? ownStrings.join(' ') : apiCalls.join(' '));
    if (combined.length > 0 && SUBJECT_PREFILTER_RE.test(combined)) {
      const tokenizedCombined = combined
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
        .replace(/[_-]+/g, ' ');
      const found = SUBJECT_DICTIONARY.filter(({ re }) => re.test(tokenizedCombined));
      // REG-NAME-SUBJECTS: battlecats sub_1000AA4B4 updates the whole battle.
      // Its texts name both HP and battle, and the first word of the dictionary
      // won. Texts about several things do not say which one is the subject.
      if (found.length && found.length < (large ? 2 : 3)) return { ja: found[0].ja, en: found[0].en, raw: null };
    }
  }

  return DEFAULT_DATA_SUBJECT;
}

function extractCryptoTypes(seedList, ownerClassOrCrypto, ownStrings, siblingStrings, apiCalls) {
  let out = null;
  let seen = null;

  const pushLabel = (value) => {
    if (out !== null && out.length >= MAX_CRYPTO_TYPES) return;
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (!trimmed) return;
    if (out === null) {
      out = [trimmed];
      return;
    }
    if (seen === null) {
      if (out.includes(trimmed)) return;
      if (out.length >= 4) {
        seen = new Set(out);
        seen.add(trimmed);
      }
      out.push(trimmed);
      return;
    }
    if (seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };

  if (Array.isArray(seedList) && seedList.length > 0) {
    for (let i = 0; i < seedList.length; i += 1) {
      pushLabel(seedList[i]);
    }
  }

  const scanText = (text) => {
    if (typeof text !== 'string' || !text || (out !== null && out.length >= MAX_CRYPTO_TYPES)) return;
    if (!CRYPTO_PREFILTER_RE.test(text)) return;
    for (let i = 0; i < CRYPTO_PATTERNS.length; i += 1) {
      const p = CRYPTO_PATTERNS[i];
      const m = p.re.exec(text);
      if (m) {
        pushLabel(p.extract ? p.extract(m) : p.label);
      }
    }
  };

  if (Array.isArray(ownerClassOrCrypto)) {
    for (let i = 0; i < ownerClassOrCrypto.length; i += 1) {
      pushLabel(ownerClassOrCrypto[i]);
    }
  } else if (ownerClassOrCrypto) {
    scanText(ownerClassOrCrypto);
  }

  for (let i = 0; i < ownStrings.length; i += 1) scanText(ownStrings[i]);
  for (let i = 0; i < apiCalls.length; i += 1) scanText(apiCalls[i]);
  // Check sibling strings only for explicit namespace crypto types (e.g. Crypto::Value).
  for (let i = 0; i < siblingStrings.length; i += 1) {
    const s = siblingStrings[i];
    if (s.indexOf('Crypto::') !== -1) {
      const m = CRYPTO_NS_RE.exec(s);
      if (m) pushLabel(m[0]);
    }
  }

  return out ?? EMPTY_ARR;
}

// REG-NAME-CONFIDENCE (tests/semantic-namer.test.mjs). The class of a function
// and its action have separate grounds, and a name is only as sure as the weaker
// one. A call of the function itself shows an action. A word in a text, or a
// field that is read, changed and written back, only suggests one: the field may
// be a reference count or belong to another object. Texts of sibling methods say
// nothing about this function. In a large function a changed field is one of
// many. auto_tree.cpp decide() makes the same decision for automatic analysis.
function decideActions(ownStrings, apiCalls, cryptoTypes, ownCrypto, hinted, writes, rmwInfo, large) {
  const text = ownStrings.length || apiCalls.length ? `${ownStrings.join(' ')} ${apiCalls.join(' ')}` : '';
  const known = ALL_PURPOSES_RE.test(text);
  const inText = re => known && re.test(text);
  const inCalls = re => apiCalls.some(call => re.test(call));
  const shown = [], suggested = [];
  const emit = (action, sure) => { (sure && !large ? shown : suggested).push(action); };
  const changed = Boolean(rmwInfo && rmwInfo.count > 0);
  const save = inCalls(SAVE_RE) || inText(SAVE_RE), verify = inText(VERIFY_RE);
  if (inText(PURCHASE_RE)) emit(ACTION_PURCHASE, inCalls(PURCHASE_RE));
  if (verify) emit(ACTION_VERIFY, ownCrypto || inCalls(VERIFY_RE));
  if (cryptoTypes.length && ownCrypto && ((!save && !verify) || inText(ENCRYPT_RE)))
    emit(ACTION_CRYPTO, hinted || inCalls(ENCRYPT_RE)
      || extractCryptoTypes(null, null, EMPTY_ARR, EMPTY_ARR, apiCalls).length > 0);
  if (save) emit(ACTION_SAVE, inCalls(SAVE_RE));
  else {
    const state = changed || writes, told = inText(MUTATE_RE);
    // A changed value and a text that names the change agree.
    if ((!large && state) || told)
      emit(rmwInfo?.clamped ? ACTION_UPDATE_CLAMPED : ACTION_UPDATE,
        rmwInfo?.clamped || inCalls(MUTATE_RE) || (state && told));
    if (inText(LOAD_RE)) emit(ACTION_LOAD, inCalls(LOAD_RE));
  }
  if (inText(NETWORK_RE)) emit(ACTION_NETWORK, inCalls(NETWORK_RE));
  if (inText(AUDIO_RE)) emit(ACTION_AUDIO, inCalls(AUDIO_RE));
  if (inText(UI_RE)) emit(ACTION_UI, inCalls(UI_RE));
  // An action that is only suggested does not dilute one that is shown.
  const strong = shown.length > 0, actions = strong ? shown : suggested;
  return { actions: actions.length ? actions.slice(0, 2) : EMPTY_ARR, strong };
}

function formatPlainPreview(arr, max) {
  const n = arr.length < max ? arr.length : max;
  if (n === 1) return arr[0];
  if (n === 2) return `${arr[0]}, ${arr[1]}`;
  return `${arr[0]}, ${arr[1]}, ${arr[2]}`;
}

function formatQuotedPreview(arr, max) {
  const n = arr.length < max ? arr.length : max;
  if (n === 1) return `"${arr[0]}"`;
  if (n === 2) return `"${arr[0]}", "${arr[1]}"`;
  return `"${arr[0]}", "${arr[1]}", "${arr[2]}"`;
}

function formatNaming(
  subject,
  actions,
  confidence,
  ownerClass,
  folderPath,
  ownStrings,
  siblingStrings,
  apiCalls,
  cryptoTypes,
  writesGlobalSingleton,
  rmwInfo,
  callerOwners,
  isShared,
  sharedOwners,
) {
  const reasons = [];

  if (ownerClass) {
    reasons.push(`所属クラス: ${ownerClass}`);
  } else if (isShared && sharedOwners.length > 0) {
    reasons.push(`複数クラス共有メソッド: ${formatPlainPreview(sharedOwners, 3)}`);
  } else if (folderPath && folderPath !== 'Unclassified') {
    reasons.push(`仮想フォルダ分類: ${folderPath}`);
  }
  if (ownStrings.length > 0) {
    reasons.push(`参照文字列: ${formatQuotedPreview(ownStrings, 3)}`);
  }
  if (apiCalls.length > 0) {
    reasons.push(`呼び出しAPI: ${formatPlainPreview(apiCalls, 3)}`);
  }
  if (cryptoTypes.length > 0) {
    reasons.push(`暗号・検証型: ${formatPlainPreview(cryptoTypes, 3)}`);
  }
  if (writesGlobalSingleton) {
    reasons.push(rmwInfo && rmwInfo.count > 0
      ? `状態書き換え（RMW ${rmwInfo.count} 件${rmwInfo.clamped ? '・クランプあり' : ''}）`
      : 'グローバル状態または保存先への書き込み');
  }
  if (siblingStrings.length > 0 && ownStrings.length === 0) {
    reasons.push(`兄弟メソッド文脈: ${formatQuotedPreview(siblingStrings, 2)}`);
  }
  if (callerOwners.length > 0) {
    reasons.push(`呼び出し元クラス: ${formatPlainPreview(callerOwners, 2)}`);
  }

  // Strict anti-fabrication rule for low confidence.
  if (confidence === 'low') {
    if (reasons.length === 0) {
      reasons.push('直接的なクラス・文字列・API の根拠が不足しているため推定を保留');
    }
    return {
      labelJa: LOW_CONFIDENCE_LABEL_JA,
      nameEn: null,
      confidence: 'low',
      reasons,
    };
  }

  if (actions.length) {
    const [first, second] = actions;
    const labelJa = `${subject.ja}の${first.ja}` + (second ? `と${second.ja}` : '');
    const suffix = second ? `And${second.enVerb[0].toUpperCase()}${second.enVerb.slice(1)}` : '';
    const nameEn = `${first.enVerb}${suffix}${subject.en}`;
    const naming = { labelJa, nameEn, confidence, reasons };
    // REG-BODY-ACTION: sibling strings and broad mutation tags can suggest
    // "save" for a getter. Keep direct string/API actions authoritative.
    return ownerClass && !ownStrings.length && !apiCalls.length
      ? rememberSubject(naming, subject, false) : naming;
  }

  // Only the class, the role folder or the topic of the texts is known.
  return genericNaming(subject, confidence, reasons, ownerClass);
}

// Top-level factory so V8 shared closure Context does not retain build-time temporaries.
function createLazyTier1CardBuilder(isUnified, ownerMediumNamingCache, fnToFolderId, treeNodes, emptyEvidence, fallbackRttiByFunc, bodies) {
  return function buildLazyTier1Card(va, ref) {
    const ownerClass = isUnified ? ref.className : ref.primaryOwner;
    let cachedNaming = ownerMediumNamingCache.get(ownerClass);
    if (!cachedNaming) {
      const subject = extractSubject(ownerClass, null, [], []);
      cachedNaming = Object.freeze(genericNaming(subject, 'medium', Object.freeze([`所属クラス: ${ownerClass}`]), ownerClass));
      ownerMediumNamingCache.set(ownerClass, cachedNaming);
    }
    const fid = fnToFolderId.get(va) ?? null;
    const folderPath = fid && treeNodes ? (treeNodes.get(fid)?.fullPath ?? null) : null;
    let slotIndex = (typeof ref.slotIndex === 'number' && Number.isInteger(ref.slotIndex))
      ? ref.slotIndex
      : null;
    let slotOwner = ref.isShared === false ? ownerClass : null;
    if (slotIndex === null && fallbackRttiByFunc !== null) {
      const rRef = fallbackRttiByFunc.get(va);
      if (typeof rRef?.slotIndex === 'number' && Number.isInteger(rRef.slotIndex)) {
        slotIndex = rRef.slotIndex;
        slotOwner = rRef.isShared === false ? rRef.primaryOwner : null;
      }
    }
    return new SemanticCard(va, ownerClass, folderPath, slotIndex, emptyEvidence, cachedNaming, slotOwner, bodies);
  };
}

/**
 * Build per-function evidence cards and human-readable semantic names.
 *
 * @param {any} [opts]
 * @returns {{
 *   byFunction: Map<bigint, {
 *     addr: bigint,
 *     ownerClass: string | null,
 *     folderPath: string | null,
 *     slotIndex: number | null,
 *     evidence: {
 *       ownStrings: string[],
 *       siblingStrings: string[],
 *       apiCalls: string[],
 *       cryptoTypes: string[],
 *       writesGlobalSingleton: boolean,
 *       callerOwners: string[],
 *     },
 *     naming: {
 *       labelJa: string,
 *       nameEn: string | null,
 *       confidence: 'high' | 'medium' | 'low',
 *       reasons: string[],
 *     },
 *   }>,
 *   stats: {
 *     totalScored: number,
 *     highCount: number,
 *     mediumCount: number,
 *     lowCount: number,
 *     elapsedMs: number,
 *   },
 * }}
 */
export function buildSemanticNames(opts = {}) {
  const steps = buildSemanticNamesSteps(opts);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

/** @param {Parameters<typeof buildSemanticNames>[0]} [opts] */
export function* buildSemanticNamesSteps(opts = {}) {
  const started = nowMs();
  const o = opts && typeof opts === 'object' ? opts : {};

  const virtualTree = o.virtualTree && typeof o.virtualTree === 'object' ? o.virtualTree : null;
  const tiny = o.tinyFunctions?.byAddress ?? virtualTree?.tinyFunctions?.byAddress;
  const shortBodies = tiny instanceof Map ? tiny : null;
  const flows = o.conditionFlows;
  const warnings = flows?.warnings instanceof Map ? flows.warnings : null;
  const flowStats = flows?.partial ? {
    ...(warnings ? { conditionFlowWarnings: warnings } : {}),
    conditionFlowPartial: true, conditionFlowUndecided: flows.undecided, conditionFlowReasons: flows.reasons,
  } : {};
  // REG-FLOW-PROBE (wasm-rtti-xref-pipeline.test.mjs): a size-only
  // "tiny" tag must not hide a proven condition or its RTTI warning.
  const bodies = flows instanceof Map && (flows.size || warnings)
    ? { warnings, get(va) {
        const body = shortBodies?.get(va);
        return body && body.kind !== 'tiny' ? body : flows.get(va) ?? body;
      } } : shortBodies;
  const unifiedMetadata = o.unifiedMetadata && typeof o.unifiedMetadata === 'object' ? o.unifiedMetadata : null;
  const cxxRtti = o.cxxRtti && typeof o.cxxRtti === 'object' ? o.cxxRtti : null;
  const xrefLinks = o.xrefLinks && typeof o.xrefLinks === 'object' ? o.xrefLinks : null;
  // 1. Normalize ownership metadata maps first (zero-copy when already Map<bigint, ...>).
  const unifiedMethods = isFastBigIntMap(unifiedMetadata?.methodsByFn)
    ? unifiedMetadata.methodsByFn
    : normalizeFuncMap(unifiedMetadata?.methodsByFn ?? null, (v) => (v && typeof v === 'object' ? v : null));
  const rttiByFunc = isFastBigIntMap(cxxRtti?.byFunction)
    ? cxxRtti.byFunction
    : normalizeFuncMap(cxxRtti?.byFunction ?? null, (v) => (v && typeof v === 'object' ? v : null));

  // Normalize virtualTree functionToFolderId (zero-copy when already Map<bigint, string>).
  const fnToFolderId = isFastBigIntMap(virtualTree?.functionToFolderId)
    ? virtualTree.functionToFolderId
    : normalizeFuncMap(virtualTree?.functionToFolderId ?? null, (v) => (typeof v === 'string' ? v : null));
  const treeNodes = virtualTree?.nodes instanceof Map ? virtualTree.nodes : null;
  const vaLocalityByAddr = virtualTree?.vaLocalityByAddr instanceof Map
    ? virtualTree.vaLocalityByAddr
    : null;
  const hasVaLocality = Boolean(vaLocalityByAddr && vaLocalityByAddr.size > 0);
  const getTreeFunctionSource = typeof virtualTree?.getFunctionSource === 'function'
    ? virtualTree.getFunctionSource
    : null;

  // 2. Normalize evidence maps (filter xrefLinks to SINGLETON_WRITE_TAGS or unregistered cxxClass).
  const hasRmwInput = Boolean(
    (Array.isArray(o.rmw) && o.rmw.length > 0)
    || (Array.isArray(o.rmw?.hits) && o.rmw.hits.length > 0)
    || (Array.isArray(o.x86Rmw) && o.x86Rmw.length > 0)
    || (Array.isArray(o.x86Rmw?.hits) && o.x86Rmw.hits.length > 0),
  );
  const native = o.autoWasm ? o.autoTree : null;
  if (o.autoWasm && (!native?.semanticSteps || !native.evidenceLists))
    throw Object.assign(new Error('自動解析に必要な WASM 処理がありません（semantic names）'), { code: 'AUTO_WASM_REQUIRED' });
  // REG-NAME-SIZE (tests/wasm-auto-tree.test.mjs): a 0x9000 byte function that
  // calls _fwrite was "saveCurrency", high, when the program had no RMW hit at
  // all, because the sizes were dropped with the hits. A functionList callback
  // is read once, below, and gives no sizes (REG-TREE-QUEUE-PREFIX).
  const intervals = !hasRmwInput && typeof o.functions?.functionList === 'function' ? [] : native && o.functions?.[Symbol.for('hex.normalizedFunctions')]
    ? o.functions : normalizeFunctionsToIntervals(o.functions, native);
  const stringsMap = native ? native.evidenceLists(nativeEvidenceInput(o.stringsByFunc))
    : normalizeFuncMap(o.stringsByFunc, normalizeStringItems);
  const apisMap = native ? native.evidenceLists(nativeEvidenceInput(o.apisByFunc), true)
    : normalizeFuncMap(o.apisByFunc, normalizeApiItems);
  const cryptoHintMap = ingestCryptoHints(o.cryptoHints, native);
  const EMPTY_EVIDENCE = Object.freeze({
    ownStrings: EMPTY_ARR,
    siblingStrings: EMPTY_ARR,
    apiCalls: EMPTY_ARR,
    cryptoTypes: EMPTY_ARR,
    writesGlobalSingleton: false,
    callerOwners: EMPTY_ARR,
  });
  const DEFAULT_LOW_NAMING = Object.freeze({
    labelJa: LOW_CONFIDENCE_LABEL_JA,
    nameEn: null,
    confidence: 'low',
    reasons: Object.freeze(['直接的なクラス・文字列・API の根拠が不足しているため推定を保留']),
  });
  if (native) {
    yield;
    const result = yield* native.semanticSteps(o, {
      started, bodies, unified: unifiedMethods, rtti: rttiByFunc, folders: fnToFolderId, nodes: treeNodes,
      locality: vaLocalityByAddr, strings: stringsMap, apis: apisMap, hints: cryptoHintMap, intervals,
      xrefs: normalizeFuncMap(xrefLinks?.byFunction, null), hasRmwInput, sizes: functionSizes(intervals),
      dict: {
        tags: SINGLETON_WRITE_TAGS, subjects: SUBJECT_DICTIONARY, folderSubjects: ROLE_FOLDER_SUBJECTS,
        generic: GENERIC_CLASS_SEGMENTS, crypto: CRYPTO_PATTERNS, data: DEFAULT_DATA_SUBJECT,
        purposes: [ALL_PURPOSES_RE, VERIFY_RE, SAVE_RE, LOAD_RE, ENCRYPT_RE, NETWORK_RE, PURCHASE_RE, AUDIO_RE, UI_RE, MUTATE_RE],
        actions: [null, ACTION_PURCHASE, ACTION_VERIFY, ACTION_CRYPTO, ACTION_SAVE, ACTION_UPDATE_CLAMPED,
          ACTION_UPDATE, ACTION_LOAD, ACTION_NETWORK, ACTION_AUDIO, ACTION_UI],
      },
      view: {
        Map: LazySemanticNameMap, Card: SemanticCard, empty: EMPTY_EVIDENCE, low: DEFAULT_LOW_NAMING,
        format: formatNaming, now: nowMs,
      },
    });
    if (flows?.partial) Object.assign(result.stats, flowStats);
    return result;
  }
  const textVaBig = toBigIntOrNull(o.textVa) ?? 0n;
  const maxFunctions = (typeof o.maxFunctions === 'number' && Number.isFinite(o.maxFunctions) && o.maxFunctions > 0)
    ? Math.floor(o.maxFunctions)
    : DEFAULT_MAX_FUNCTIONS;

  const xrefByFunc = normalizeFilteredXrefMap(xrefLinks?.byFunction ?? null, unifiedMethods, rttiByFunc);

  const rmwByFunc = new Map();
  if (hasRmwInput) {
    ingestRmwHits(o.rmw, textVaBig, intervals, rmwByFunc);
    ingestRmwHits(o.x86Rmw, textVaBig, intervals, rmwByFunc);
  }

  const hasUnifiedMethods = unifiedMethods.size > 0;
  const hasRttiByFunc = rttiByFunc.size > 0;
  const hasAnyXrefs = xrefByFunc.size > 0;

  const resolveOwnerQuick = (va) => {
    if (hasUnifiedMethods) {
      const uRef = unifiedMethods.get(va);
      if (uRef && typeof uRef.className === 'string' && uRef.className) return uRef.className;
    }
    if (hasRttiByFunc) {
      const rRef = rttiByFunc.get(va);
      if (rRef && typeof rRef.primaryOwner === 'string' && rRef.primaryOwner) return rRef.primaryOwner;
    }
    if (hasAnyXrefs) {
      const xRef = xrefByFunc.get(va);
      const xCxx = xRef && typeof xRef.cxxClass === 'object' ? xRef.cxxClass : null;
      if (xCxx && typeof xCxx.primaryOwner === 'string' && xCxx.primaryOwner) return xCxx.primaryOwner;
    }
    return null;
  };

  // Aggregate caller owners directly per callee (zero Set allocations on CSR callgraph).
  const callerOwnersByCallee = buildCallerOwnersMap(o.callgraph, resolveOwnerQuick);

  // 3. Pre-aggregate class string pools for siblingStrings (only when stringsMap is non-empty).
  const classStringPool = new Map();
  const hasAnyStrings = stringsMap.size > 0;
  const hasAnyApis = apisMap.size > 0;
  const hasAnyCryptoHints = cryptoHintMap.size > 0;
  const hasAnyRmw = rmwByFunc.size > 0;
  const hasAnyCallers = callerOwnersByCallee.size > 0;

  if (hasAnyStrings) {
    for (const [va, ownStrs] of stringsMap.entries()) {
      if (!ownStrs || ownStrs.length === 0) continue;
      const ownerClass = resolveOwnerQuick(va);
      if (!ownerClass) continue;
      let pool = classStringPool.get(ownerClass);
      if (!pool) {
        pool = {
          list: [],
          seen: new Set(),
          top12: null,
          siblingCrypto: null,
          siblingEvidence: null,
          siblingNaming: null,
        };
        classStringPool.set(ownerClass, pool);
      }
      for (let i = 0; i < ownStrs.length && pool.list.length < MAX_CLASS_STRING_POOL; i += 1) {
        pushUniqueBounded(pool.list, pool.seen, ownStrs[i], MAX_CLASS_STRING_POOL);
      }
    }
  }
  const hasClassPools = classStringPool.size > 0;

  // Per-class caches to avoid redundant regex scans across 10k+ classes / 50k+ methods.
  const ownerSubjectCache = new Map();
  const ownerCryptoCache = new Map();
  const ownerMediumNamingCache = new Map();
  const folderLowNamingCache = new Map();
  const getOwnerSubject = (ownerClass) => {
    let cached = ownerSubjectCache.get(ownerClass);
    if (!cached) {
      cached = extractSubject(ownerClass, null, EMPTY_ARR, EMPTY_ARR);
      ownerSubjectCache.set(ownerClass, cached);
    }
    return cached;
  };
  const getOwnerCrypto = (ownerClass) => {
    if (!CRYPTO_PREFILTER_RE.test(ownerClass)) return EMPTY_ARR;
    let cached = ownerCryptoCache.get(ownerClass);
    if (!cached) {
      cached = extractCryptoTypes(null, ownerClass, EMPTY_ARR, EMPTY_ARR, EMPTY_ARR);
      ownerCryptoCache.set(ownerClass, cached);
    }
    return cached;
  };
  const getOwnerMediumNaming = (ownerClass) => {
    let cachedNaming = ownerMediumNamingCache.get(ownerClass);
    if (!cachedNaming) {
      const subject = getOwnerSubject(ownerClass);
      cachedNaming = Object.freeze(genericNaming(subject, 'medium', Object.freeze([`所属クラス: ${ownerClass}`]), ownerClass));
      ownerMediumNamingCache.set(ownerClass, cachedNaming);
    }
    return cachedNaming;
  };

  const sizeKiB = functionSizes(intervals);

  // 4. Score and generate FunctionEvidenceCard using hybrid 3-layer LazySemanticNameMap.
  const byFunction = new LazySemanticNameMap(EMPTY_EVIDENCE, DEFAULT_LOW_NAMING);
  let highCount = 0;
  let mediumCount = 0;
  let lowCount = 0;

  const scoreFunction = (va, skipHasCheck = false) => {
    if (va == null || byFunction.size >= maxFunctions) return;
    if (!skipHasCheck && byFunction.has(va)) return;
    const uRef = hasUnifiedMethods ? (unifiedMethods.get(va) ?? null) : null;
    const rRef = hasRttiByFunc ? (rttiByFunc.get(va) ?? null) : null;
    const xRef = hasAnyXrefs ? (xrefByFunc.get(va) ?? null) : null;
    const xCxx = xRef && typeof xRef.cxxClass === 'object' ? xRef.cxxClass : null;

    let ownerClass = null;
    if (uRef && typeof uRef.className === 'string' && uRef.className) {
      ownerClass = uRef.className;
    } else if (rRef && typeof rRef.primaryOwner === 'string' && rRef.primaryOwner) {
      ownerClass = rRef.primaryOwner;
    } else if (xCxx && typeof xCxx.primaryOwner === 'string' && xCxx.primaryOwner) {
      ownerClass = xCxx.primaryOwner;
    }

    const folderId = fnToFolderId.get(va) ?? null;
    const treeNode = folderId && treeNodes ? (treeNodes.get(folderId) ?? null) : null;
    const folderPath = treeNode && typeof treeNode.fullPath === 'string' ? treeNode.fullPath : null;

    const ownStrings = hasAnyStrings ? (stringsMap.get(va) ?? EMPTY_ARR) : EMPTY_ARR;
    const apiCalls = hasAnyApis ? (apisMap.get(va) ?? EMPTY_ARR) : EMPTY_ARR;
    const rmwInfo = hasAnyRmw ? (rmwByFunc.get(va) ?? null) : null;
    const callerOwnersHit = hasAnyCallers ? callerOwnersByCallee.get(va) : undefined;
    const cryptoHint = hasAnyCryptoHints ? (cryptoHintMap.get(va) ?? null) : null;

    let isVaLocality = false;
    if (vaLocalityByAddr !== null) {
      isVaLocality = hasVaLocality && vaLocalityByAddr.has(va);
    } else if (getTreeFunctionSource !== null) {
      const fnSrc = getTreeFunctionSource(va);
      isVaLocality = fnSrc === 'va-locality-class' || fnSrc === 'va-locality-ns';
    }

    // Ultra-fast path for zero-evidence unclassified/VA-locality low functions.
    if (
      !ownerClass
      && (!treeNode || treeNode.source === 'unclassified' || (isVaLocality && treeNode.source !== 'api-role' && treeNode.kind !== 'role'))
      && ownStrings.length === 0
      && apiCalls.length === 0
      && !rmwInfo
      && !xRef
      && !callerOwnersHit
      && !cryptoHint
      && !uRef?.isShared
      && !rRef?.isShared
    ) {
      lowCount += 1;
      let lowNaming = DEFAULT_LOW_NAMING;
      if (folderPath && folderPath !== 'Unclassified') {
        lowNaming = folderLowNamingCache.get(folderPath);
        if (!lowNaming) {
          lowNaming = Object.freeze({
            labelJa: LOW_CONFIDENCE_LABEL_JA,
            nameEn: null,
            confidence: 'low',
            reasons: Object.freeze([`仮想フォルダ分類: ${folderPath}`]),
          });
          folderLowNamingCache.set(folderPath, lowNaming);
        }
      }
      byFunction._superSet(va, new SemanticCard(va, null, folderPath, null, EMPTY_EVIDENCE, lowNaming));
      return;
    }

    // REG-RTTI-SLOT-NAME: unified ownership can disagree with a fallback
    // RTTI link. Only use a slot label from its own explicitly unshared row.
    let slotIndex = null, slotOwner = null;
    if (typeof uRef?.slotIndex === 'number' && Number.isInteger(uRef.slotIndex)) {
      slotIndex = uRef.slotIndex;
      if (uRef.isShared === false) slotOwner = uRef.className;
    } else if (typeof rRef?.slotIndex === 'number' && Number.isInteger(rRef.slotIndex)) {
      slotIndex = rRef.slotIndex;
      if (rRef.isShared === false) slotOwner = rRef.primaryOwner;
    } else if (typeof xCxx?.slotIndex === 'number' && Number.isInteger(xCxx.slotIndex)) {
      slotIndex = xCxx.slotIndex;
      if (xCxx.isShared === false) slotOwner = xCxx.primaryOwner;
    }

    // Fast path for Tier 1 class-owned methods with no direct strings/APIs/RMW/callers/hints.
    if (
      ownerClass
      && ownStrings.length === 0
      && apiCalls.length === 0
      && !rmwInfo
      && !xRef
      && !callerOwnersHit
      && !cryptoHint
    ) {
      const pool = hasClassPools ? classStringPool.get(ownerClass) : undefined;
      if (!pool || pool.list.length === 0) {
        const ownerCrypto = getOwnerCrypto(ownerClass);
        if (ownerCrypto.length === 0) {
          mediumCount += 1;
          byFunction._superSet(
            va,
            new SemanticCard(va, ownerClass, folderPath, slotIndex, EMPTY_EVIDENCE, getOwnerMediumNaming(ownerClass), slotOwner, bodies),
          );
          return;
        }
      } else {
        if (pool.siblingNaming === null) {
          if (pool.top12 === null) {
            pool.top12 = pool.list.length <= MAX_SIBLING_STRINGS
              ? pool.list
              : pool.list.slice(0, MAX_SIBLING_STRINGS);
          }
          const ownerCrypto = getOwnerCrypto(ownerClass);
          const sibCrypto = extractCryptoTypes(null, ownerCrypto, EMPTY_ARR, pool.top12, EMPTY_ARR);
          pool.siblingCrypto = sibCrypto;
          const sibSubject = getOwnerSubject(ownerClass);
          pool.siblingNaming = Object.freeze(formatNaming(
            sibSubject,
            EMPTY_ARR,
            'medium',
            ownerClass,
            null,
            EMPTY_ARR,
            pool.top12,
            EMPTY_ARR,
            sibCrypto,
            false,
            null,
            EMPTY_ARR,
            false,
            EMPTY_ARR,
          ));
          pool.siblingEvidence = Object.freeze({
            ownStrings: EMPTY_ARR,
            siblingStrings: pool.top12,
            apiCalls: EMPTY_ARR,
            cryptoTypes: sibCrypto,
            writesGlobalSingleton: false,
            callerOwners: EMPTY_ARR,
          });
        }
        mediumCount += 1;
        byFunction._superSet(
          va,
          new SemanticCard(va, ownerClass, folderPath, slotIndex, pool.siblingEvidence, pool.siblingNaming, slotOwner, bodies),
        );
        return;
      }
    }

    const isShared = Boolean(uRef?.isShared || rRef?.isShared || xCxx?.isShared);
    const sharedOwners = Array.isArray(uRef?.sharedOwners)
      ? uRef.sharedOwners
      : (Array.isArray(rRef?.sharedOwners)
        ? rRef.sharedOwners
        : (Array.isArray(xCxx?.sharedOwners) ? xCxx.sharedOwners : EMPTY_ARR));

    // Collect siblingStrings (excluding ownStrings) lazily without allocating unless non-empty.
    let siblingStrings = EMPTY_ARR;
    if (ownerClass && hasClassPools) {
      const pool = classStringPool.get(ownerClass);
      if (pool && pool.list.length > 0) {
        const ownLen = ownStrings.length;
        if (ownLen === 0) {
          if (pool.top12 === null) {
            pool.top12 = pool.list.length <= MAX_SIBLING_STRINGS
              ? pool.list
              : pool.list.slice(0, MAX_SIBLING_STRINGS);
          }
          siblingStrings = pool.top12;
        } else {
          let sibs = null;
          if (ownLen === 1) {
            const own0 = ownStrings[0];
            for (let i = 0; i < pool.list.length; i += 1) {
              const s = pool.list[i];
              if (s !== own0) {
                if (sibs === null) sibs = [s];
                else {
                  sibs.push(s);
                  if (sibs.length >= MAX_SIBLING_STRINGS) break;
                }
              }
            }
          } else if (ownLen <= 4) {
            for (let i = 0; i < pool.list.length; i += 1) {
              const s = pool.list[i];
              if (!ownStrings.includes(s)) {
                if (sibs === null) sibs = [s];
                else {
                  sibs.push(s);
                  if (sibs.length >= MAX_SIBLING_STRINGS) break;
                }
              }
            }
          } else {
            const ownSet = new Set(ownStrings);
            for (let i = 0; i < pool.list.length; i += 1) {
              const s = pool.list[i];
              if (!ownSet.has(s)) {
                if (sibs === null) sibs = [s];
                else {
                  sibs.push(s);
                  if (sibs.length >= MAX_SIBLING_STRINGS) break;
                }
              }
            }
          }
          if (sibs !== null) siblingStrings = sibs;
        }
      }
    }

    const callerOwners = callerOwnersHit ?? EMPTY_ARR;

    // Extract cryptoTypes (reuse per-class ownerCryptoCache).
    const ownerCrypto = ownerClass ? getOwnerCrypto(ownerClass) : EMPTY_ARR;
    const cryptoTypes = (cryptoHint || ownStrings.length > 0 || siblingStrings.length > 0 || apiCalls.length > 0)
      ? extractCryptoTypes(cryptoHint, ownerCrypto, ownStrings, siblingStrings, apiCalls)
      : (ownerCrypto.length > 0 ? ownerCrypto.slice() : EMPTY_ARR);

    // Determine writesGlobalSingleton.
    let writesGlobalSingleton = Boolean(rmwInfo && rmwInfo.count > 0);
    if (!writesGlobalSingleton && xRef && Array.isArray(xRef.tags)) {
      for (let i = 0; i < xRef.tags.length; i += 1) {
        if (SINGLETON_WRITE_TAGS.has(xRef.tags[i])) {
          writesGlobalSingleton = true;
          break;
        }
      }
    }
    const writesState = writesGlobalSingleton;
    if (!writesGlobalSingleton && apiCalls.length > 0) {
      for (let i = 0; i < apiCalls.length; i += 1) {
        if (SAVE_RE.test(apiCalls[i])) {
          writesGlobalSingleton = true;
          break;
        }
      }
    }

    // Confidence calibration (Contract 5, and REG-NAME-CONFIDENCE: a name with
    // neither a class, a topic nor an action asserts nothing and stays low).
    const isTier1Tree = Boolean(
      !isVaLocality
      && treeNode
      && (treeNode.source === 'cxx-rtti' || treeNode.source === 'objc' || treeNode.source === 'swift'),
    );
    const hasTier1Owner = Boolean(ownerClass || isTier1Tree);
    const isTier2Role = Boolean(
      treeNode
      && (treeNode.source === 'api-role' || treeNode.kind === 'role'),
    );
    const hasTier2OrStringEvidence = Boolean(isTier2Role || ownStrings.length > 0 || apiCalls.length > 0 || cryptoTypes.length > 0);

    const large = (sizeKiB?.get(va) ?? 0) >= LARGE_FUNCTION_KIB;
    const ownCrypto = Boolean(cryptoHint?.length)
      || extractCryptoTypes(null, null, ownStrings, EMPTY_ARR, apiCalls).length > 0;
    const known = hasTier1Owner || hasTier2OrStringEvidence;
    const { actions, strong } = known
      ? decideActions(ownStrings, apiCalls, cryptoTypes, ownCrypto, Boolean(cryptoHint?.length), writesState, rmwInfo, large)
      : { actions: EMPTY_ARR, strong: false };
    const subject = ownerClass
      ? getOwnerSubject(ownerClass)
      : extractSubject(ownerClass, folderPath, ownStrings, apiCalls, large);
    let confidence;
    if (ownerClass && strong && !subject.loose) {
      confidence = 'high';
      highCount += 1;
    } else if (known && (ownerClass || actions.length || subject !== DEFAULT_DATA_SUBJECT)) {
      confidence = 'medium';
      mediumCount += 1;
    } else {
      confidence = 'low';
      lowCount += 1;
    }

    const hasNoEvidence = (
      ownStrings.length === 0
      && siblingStrings.length === 0
      && apiCalls.length === 0
      && cryptoTypes.length === 0
      && !writesGlobalSingleton
      && callerOwners.length === 0
    );

    let naming;
    if (confidence === 'medium' && ownerClass && actions.length === 0 && hasNoEvidence) {
      naming = getOwnerMediumNaming(ownerClass);
    } else if (
      confidence === 'low'
      && hasNoEvidence
      && !ownerClass
      && (!isShared || sharedOwners.length === 0)
      && (!folderPath || folderPath === 'Unclassified')
    ) {
      naming = DEFAULT_LOW_NAMING;
    } else {
      naming = formatNaming(
        subject,
        actions,
        confidence,
        ownerClass,
        folderPath,
        ownStrings,
        siblingStrings,
        apiCalls,
        cryptoTypes,
        writesGlobalSingleton,
        rmwInfo,
        callerOwners,
        isShared,
        sharedOwners,
      );
    }

    const evidence = hasNoEvidence
      ? EMPTY_EVIDENCE
      : {
          ownStrings: ownStrings === EMPTY_ARR ? EMPTY_ARR : ownStrings,
          siblingStrings,
          apiCalls: apiCalls === EMPTY_ARR ? EMPTY_ARR : apiCalls,
          cryptoTypes,
          writesGlobalSingleton,
          callerOwners,
        };

    byFunction._superSet(va, new SemanticCard(va, ownerClass, folderPath, slotIndex, evidence, naming, slotOwner, bodies));
  };

  // --- Layer 1 (eager super Map): Direct evidence & non-trivial Tier 2/3 nodes ---
  if (hasAnyRmw) {
    for (const va of rmwByFunc.keys()) {
      scoreFunction(va, true);
    }
  }
  if (hasAnyStrings) {
    if (byFunction._superSize === 0) {
      for (const va of stringsMap.keys()) scoreFunction(va, true);
    } else {
      for (const va of stringsMap.keys()) {
        if (!MAP_PROTO_HAS.call(byFunction, va)) scoreFunction(va, true);
      }
    }
  }
  if (hasAnyApis) {
    if (byFunction._superSize === 0) {
      for (const va of apisMap.keys()) scoreFunction(va, true);
    } else {
      for (const va of apisMap.keys()) {
        if (!MAP_PROTO_HAS.call(byFunction, va)) scoreFunction(va, true);
      }
    }
  }
  if (hasAnyCryptoHints) {
    for (const va of cryptoHintMap.keys()) {
      if (!MAP_PROTO_HAS.call(byFunction, va)) scoreFunction(va, true);
    }
  }
  if (hasAnyXrefs) {
    for (const va of xrefByFunc.keys()) {
      if (!MAP_PROTO_HAS.call(byFunction, va)) scoreFunction(va, true);
    }
  }
  if (hasAnyCallers) {
    for (const va of callerOwnersByCallee.keys()) {
      if (!MAP_PROTO_HAS.call(byFunction, va)) scoreFunction(va, true);
    }
  }
  if (treeNodes !== null) {
    for (const node of treeNodes.values()) {
      if (!node || node.id === 'root' || node.id === 'Unclassified' || node.source === 'unclassified') continue;
      if (node.source === 'cxx-rtti' || node.source === 'objc' || node.source === 'swift') continue;
      const addrs = node.functionAddrs;
      if (!Array.isArray(addrs) || addrs.length === 0) continue;
      for (let i = 0; i < addrs.length && byFunction._superSize < maxFunctions; i += 1) {
        const va = addrs[i];
        if (!byFunction._superHas(va)) scoreFunction(va, true);
      }
    }
  }

  // --- Layer 2 (_attachLazyTier1): Pure Tier 1 class-owned methods ---
  const tier1Source = hasUnifiedMethods ? unifiedMethods : (hasRttiByFunc ? rttiByFunc : null);
  if (tier1Source !== null && byFunction._superSize + tier1Source.size <= maxFunctions) {
    const ownerIsCrypto = new Map();
    const hasInitialSuper = byFunction._superSize > 0;
    let lazyTier1Count = 0;

    const classifyTier1 = (va, ownerClass, isShared) => {
      if (hasInitialSuper && byFunction._superHas(va)) return;
      if (
        !isShared
        && typeof ownerClass === 'string'
        && ownerClass.length > 0
        && (!hasClassPools || !classStringPool.has(ownerClass))
      ) {
        let isCrypto = ownerIsCrypto.get(ownerClass);
        if (isCrypto === undefined) {
          isCrypto = CRYPTO_PREFILTER_RE.test(ownerClass) && getOwnerCrypto(ownerClass).length > 0;
          ownerIsCrypto.set(ownerClass, isCrypto);
        }
        if (!isCrypto) {
          mediumCount += 1;
          lazyTier1Count += 1;
          return;
        }
      }
      scoreFunction(va, true);
    };

    if (hasUnifiedMethods && typeof tier1Source._forEachUnified === 'function') {
      tier1Source._forEachUnified((va, _lang, className, _methodName, isShared) => {
        classifyTier1(va, className ?? null, Boolean(isShared));
      });
    } else if (!hasUnifiedMethods && typeof tier1Source._forEachPrimary === 'function') {
      tier1Source._forEachPrimary((va, primaryOwner, isShared) => {
        classifyTier1(va, primaryOwner, Boolean(isShared));
      });
    } else if (hasUnifiedMethods) {
      for (const [va, uRef] of tier1Source.entries()) {
        classifyTier1(va, uRef?.className ?? null, Boolean(uRef?.isShared));
      }
    } else {
      for (const [va, rRef] of tier1Source.entries()) {
        classifyTier1(va, rRef?.primaryOwner ?? null, Boolean(rRef?.isShared));
      }
    }

    if (lazyTier1Count > 0) {
      const cardBuilder = createLazyTier1CardBuilder(
        hasUnifiedMethods,
        ownerMediumNamingCache,
        fnToFolderId,
        treeNodes,
        EMPTY_EVIDENCE,
        (hasUnifiedMethods && hasRttiByFunc) ? rttiByFunc : null,
        bodies,
      );
      byFunction._attachLazyTier1(tier1Source, cardBuilder, lazyTier1Count);
    }

    const rttiFullyCoveredByUnified = Boolean(
      hasUnifiedMethods
      && hasRttiByFunc
      && unifiedMethods._backing === rttiByFunc
      && unifiedMethods._deleted === null
      && unifiedMethods._initialBackingCount === rttiByFunc.size,
    );
    if (hasUnifiedMethods && hasRttiByFunc && !rttiFullyCoveredByUnified && byFunction.size < maxFunctions) {
      const t1Has = makeTier1HasFn(byFunction._tier1Source);
      let currentSize = byFunction.size;
      if (typeof rttiByFunc._forEachPrimary === 'function') {
        rttiByFunc._forEachPrimary((va) => {
          if (currentSize >= maxFunctions) return;
          if ((t1Has !== null && t1Has(va)) || byFunction._superHas(va)) return;
          scoreFunction(va, true);
          currentSize = byFunction.size;
        });
      } else {
        for (const va of rttiByFunc.keys()) {
          if (currentSize >= maxFunctions) break;
          if ((t1Has !== null && t1Has(va)) || byFunction._superHas(va)) continue;
          scoreFunction(va, true);
          currentSize = byFunction.size;
        }
      }
    }
  } else {
    if (hasUnifiedMethods) {
      for (const va of unifiedMethods.keys()) {
        if (!byFunction._superHas(va)) scoreFunction(va, true);
      }
    }
    if (hasRttiByFunc) {
      for (const va of rttiByFunc.keys()) {
        if (!byFunction._superHas(va)) scoreFunction(va, true);
      }
    }
  }

  // --- Layer 2b: VA-locality (Tier 3b) functions placed inside Tier-1 folder nodes ---
  if (hasVaLocality && byFunction.size < maxFunctions) {
    const t1HasVaLoc = makeTier1HasFn(byFunction._tier1Source);
    let currentSize = byFunction.size;
    for (const rawVa of vaLocalityByAddr.keys()) {
      if (currentSize >= maxFunctions) break;
      const va = typeof rawVa === 'bigint' ? rawVa : toBigIntOrNull(rawVa);
      if (va === null) continue;
      if (byFunction._superHas(va)) continue;
      if (t1HasVaLoc !== null && t1HasVaLoc(va)) continue;
      scoreFunction(va, true);
      currentSize = byFunction.size;
    }
  }

  // --- Layer 3 (_attachUnclassified): Pure unclassified functions ---
  const unclassNode = treeNodes ? treeNodes.get('Unclassified') : null;
  if (unclassNode && Array.isArray(unclassNode.functionAddrs) && unclassNode.functionAddrs.length > 0) {
    const avail = maxFunctions - byFunction.size;
    if (avail > 0) {
      const actualCount = byFunction._attachUnclassified(unclassNode.functionAddrs, avail);
      lowCount += actualCount;
    }
  }

  // --- Tail coverage: remaining virtualTree entries & disjoint o.functions ---
  const t1HasTail = makeTier1HasFn(byFunction._tier1Source);
  if (byFunction.size < fnToFolderId.size && byFunction.size < maxFunctions) {
    let currentSize = byFunction.size;
    for (const va of fnToFolderId.keys()) {
      if (currentSize >= maxFunctions) break;
      if (byFunction._superHas(va)) continue;
      if (t1HasTail !== null && t1HasTail(va)) continue;
      if (byFunction._unclassifiedAddrs !== null && binarySearchBigInt(byFunction._unclassifiedAddrs, va)) continue;
      scoreFunction(va, true);
      currentSize = byFunction.size;
    }
  }

  let functionListFallback = false;
  if (hasRmwInput) {
    // intervals is sorted ascending: check sorted _unclassifiedAddrs first via O(1) two-pointer.
    const uAddrs = byFunction._unclassifiedAddrs;
    const uLen = uAddrs ? uAddrs.length : 0;
    let uIdx = 0;
    let currentSize = byFunction.size;
    let hasSuper = byFunction._superSize > 0;
    for (let i = 0; i < intervals.length && currentSize < maxFunctions; i += 1) {
      const va = intervals[i].start;
      if (uLen > 0) {
        while (uIdx < uLen && uAddrs[uIdx] < va) uIdx += 1;
        if (uIdx < uLen && uAddrs[uIdx] === va) continue;
      }
      if (hasSuper && byFunction._superHas(va)) continue;
      if (t1HasTail !== null && t1HasTail(va)) continue;
      scoreFunction(va, true);
      currentSize = byFunction.size;
      hasSuper = true;
    }
  } else if (o.functions) {
    const uAddrs = byFunction._unclassifiedAddrs;
    const uLen = uAddrs ? uAddrs.length : 0;
    const scoreFnList = (list) => {
      if (!list || typeof list.length !== 'number') return;
      let uIdx = 0;
      let prevVa = -1n;
      let isAsc = true;
      let currentSize = byFunction.size;
      let hasSuper = byFunction._superSize > 0;
      for (let i = 0; i < list.length && currentSize < maxFunctions; i += 1) {
        const item = list[i];
        let va;
        if (typeof item === 'bigint') {
          va = item >= 0n ? item : null;
        } else if (item != null && typeof item === 'object') {
          va = typeof item.start === 'bigint'
            ? (item.start >= 0n ? item.start : null)
            : toBigIntOrNull(item.start ?? item.va ?? item.addr ?? item.address);
        } else {
          va = toBigIntOrNull(item);
        }
        if (va == null) continue;
        if (uLen > 0) {
          if (isAsc) {
            if (va < prevVa) {
              isAsc = false;
              if (binarySearchBigInt(uAddrs, va)) continue;
            } else {
              prevVa = va;
              while (uIdx < uLen && uAddrs[uIdx] < va) uIdx += 1;
              if (uIdx < uLen && uAddrs[uIdx] === va) continue;
            }
          } else if (binarySearchBigInt(uAddrs, va)) {
            continue;
          }
        }
        if (hasSuper && byFunction._superHas(va)) continue;
        if (t1HasTail !== null && t1HasTail(va)) continue;
        scoreFunction(va, true);
        currentSize = byFunction.size;
        hasSuper = true;
      }
    };
    if (Array.isArray(o.functions) || o.functions instanceof BigUint64Array || o.functions instanceof BigInt64Array) {
      scoreFnList(o.functions);
    } else if (typeof o.functions === 'object') {
      if (o.functions.symbols?.funcs) scoreFnList(o.functions.symbols.funcs);
      if (o.functions.funcs) scoreFnList(o.functions.funcs);
      if (Array.isArray(o.functions.functions)) scoreFnList(o.functions.functions);
      else if (typeof o.functions.functionList === 'function') {
        try {
          const list = o.functions.functionList(null, maxFunctions);
          if (Array.isArray(list)) scoreFnList(list);
        } catch {
          functionListFallback = true;
        }
      }
    }
  }

  return {
    byFunction,
    stats: {
      ...flowStats,
      totalScored: byFunction.size,
      highCount,
      mediumCount,
      lowCount,
      elapsedMs: Math.round((nowMs() - started) * 100) / 100,
      ...(functionListFallback ? { functionListFallback: true } : {}),
    },
  };
}
