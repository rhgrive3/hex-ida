/*
 * アプリの地図 — 数万の関数を、人が把握できる数の「部品」に畳む層。
 *
 * 関数を 1 つずつ説明できても、数万個の中から目当ての 1 つを見つけるのは無理。
 * 人が実際にやっているのは、まず
 *
 *     「このアプリは、バトルと課金と通信と画面でできている」
 *       → 「バトルは BattleManager と EnemyUnit と SkillEffect が担当している」
 *         → 「BattleManager は hp と attack と defense を持っている」
 *           → 「hp を書き換えているのはこの 3 か所」
 *
 * という絞り込み。1 画面に出るものを常に十数個に保ったまま、上から降りていける。
 * このファイルはその「地図」を作る。
 *
 * 分類の材料は 3 つとも独立している（どれか 1 つでは決めない）。
 *   1. クラス名そのもの                  … 人が付けた名前
 *   2. そのクラスが参照している文字列     … 実際の参照関係（事実）
 *   3. そのクラスが呼んでいる API の分類   … 実際の呼び出し関係（事実）
 *
 * ここも日本語は作らない。ラベルの id だけを返す。
 */
import { classifyString, featureLabelOf } from './features.js';
import { pick } from './i18n.js';
import { apiInfo, FEATURE_OF_CATEGORY } from './blocks.js';
import { vendorsOf, vendorOf } from './vendors.js';

/** 部品の見出しに使う絵文字。文字だけの一覧より、地図に見える。 */
export const CATEGORY_ICON = {
  battle: '⚔️', character: '🧑', item: '🎒', quest: '🗺️', gacha: '🎰',
  purchase: '💳', login: '🔑', social: '💬', ranking: '🏆', network: '🌐',
  save: '💾', anticheat: '🚨', ads: '📺', ui: '📱', audio: '🔊',
  tutorial: '🎓', error: '⚠️', settings: '⚙️',
  system: '🔧', unknown: '❓',
};

/** API の分類 → 地図の部品。 */
const API_CATEGORY_TO_FEATURE = {
  network: 'network', httpapi: 'network',
  crypto: 'anticheat', keychain: 'anticheat', antidebug: 'anticheat',
  storage: 'save', io: 'save', database: 'save', prefs: 'save',
  ui: 'ui', log: 'error', error: 'error',
};

const BLOCK_FEATURE_TO_CATEGORY = {
  network: 'network', security: 'anticheat', storage: 'save',
  ui: 'ui', diagnostics: 'error',
};

const CLASS_NAME_HINTS = [
  { id: 'battle', points: 3, re: /battle|combat|damage|attack|skill|buff(?!er)|enemy|monster|boss|weapon|bullet|hitbox|\bhp\b/i },
  { id: 'character', points: 3, re: /character|chara|hero|avatar|actor|unit(?!y|test)|player(?!prefs)|(?<!(?:third|first|second|1st|2nd|3rd)[\s_-]?)party|team/i },
  { id: 'item', points: 3, re: /item|inventory|equip|(?<!gar)bag|gear|material|consumable/i },
  { id: 'gacha', points: 3, re: /gacha|lottery|draw(?!er|able|ing|call|rect)|reward|bonus|present(?!er|ation|view|controller|modal|sheet|dialog)|gift|loot|treasure/i },
  { id: 'purchase', points: 3, re: /shop|storekit|store|purchase|payment|billing|\biap\b|in[\s_-]?app|\bsku\b|entitlement|receipt|product|price|checkout|wallet|currency|coin(?!cid)|gem(?!ent)|diamond|crystal|gold/i },
  { id: 'login', points: 3, re: /login|logout|auth(?!or)|account|credential|token|signin|signup|register/i },
  { id: 'login', points: 1, re: /session|profile(?:manager)?|\buser\b/i },
  { id: 'network', points: 3, re: /\bapi\b|api[a-z]{0,24}(?:client|manager|service)|http|network|request|response|socket|connection|endpoint|\burl\b|urlsession|session(?:task|manager|delegate|config)|download|upload|sync/i },
  { id: 'save', points: 3, re: /save|persist|database|\bdb\b|realm|coredata|sqlite|cache|archive|userdefault|storage/i },
  { id: 'quest', points: 3, re: /quest|stage|(?<!per|sub|trans|ad|com|inter)mission|chapter|dungeon|map(?:data|manager)|world/i },
  { id: 'social', points: 3, re: /friend|guild|clan|chat|message|mail|social|invite|follow/i },
  { id: 'ranking', points: 3, re: /rank|leaderboard|score|record|achievement/i },
  { id: 'ads', points: 3, re: /admob|applovin|unityads|ironsource|vungle|tapjoy|adcolony|interstitial|rewarded|banner|\bads?[a-z]{0,24}(?:manager|helper|view|unit)/i },
  { id: 'anticheat', points: 3, re: /jailbreak|frida(?!y)|magisk|ptrace|ssl[\s_-]?pinning|root(?:detect|check|ed|guard|jail)|tamper|integrity|antichea|cheat|security|crypt|cipher|hash(?!map|table|set|code)|keychain|obfusc|protect|guard(?!ian)/i },
  { id: 'audio', points: 3, re: /audio|sound|\bbgm\b|music|voice|\bse[\s_-]?(?:manager|player)\b/i },
  { id: 'tutorial', points: 3, re: /tutorial|onboard|(?<!layout)guide|walkthrough/i },
  { id: 'settings', points: 2, re: /setting|config|option|preference|locale|language/i },
  { id: 'error', points: 2, re: /error|exception|crash|report|logger|logging/i },
  { id: 'ui', points: 2, re: /viewcontroller|view$|view[a-z]{0,24}(?:controller|model)|button|label|cell|scene|screen|dialog|popup|\bhud\b|layout|animation|widget|window|navigation|(?<!mu)table|collection/i },
  { id: 'system', points: 1, re: /manager$|helper|util|common|base$|core$|delegate|factory|builder|observer|handler|bridge|wrapper|adapter/i },
];

export function classifyClassName(name) {
  if (typeof name !== 'string') return [];
  const s = name;
  const out = [];
  for (const h of CLASS_NAME_HINTS) {
    if (h.re.test(s)) out.push({ id: h.id, points: h.points });
  }
  return out;
}

const NAME_POINTS = 3;
const STRING_POINTS = 2;
const API_POINTS = 2;
const VENDOR_POINTS = 6;
const MAX_METHODS_PER_CLASS = 60;
const MAX_STRINGS_TO_SCAN = 4000;

const VENDOR_KIND_TO_CATEGORY = {
  ads: 'ads', analytics: 'system', marketing: 'system',
  support: 'system', library: 'system',
};

const EXTRA_LABEL = {
  system: { ja: '土台・組み込みライブラリ', en: 'Frameworks and libraries' },
  unknown: { ja: 'その他（分類できず）', en: 'Everything else' },
};

export function categoryLabel(id) {
  const extra = Object.hasOwn(EXTRA_LABEL, id) ? EXTRA_LABEL[id] : null;
  return extra ? pick(extra.ja, extra.en) : featureLabelOf(id);
}

function selectClassificationMethods(cls, limit = MAX_METHODS_PER_CLASS) {
  const instanceMethods = cls.methods || [];
  const classMethods = cls.classMethods || [];
  if (instanceMethods.length === 0) return classMethods.slice(0, limit);
  if (classMethods.length === 0) return instanceMethods.slice(0, limit);

  const selected = [];
  const maxLen = Math.max(instanceMethods.length, classMethods.length);
  for (let i = 0; i < maxLen && selected.length < limit; i++) {
    if (i < instanceMethods.length) {
      selected.push(instanceMethods[i]);
      if (selected.length >= limit) break;
    }
    if (i < classMethods.length) {
      selected.push(classMethods[i]);
      if (selected.length >= limit) break;
    }
  }
  return selected;
}

function classifyClass(cls, ctx) {
  const votes = new Map();
  const why = [];
  const add = (id, points, code, detail) => {
    if (!id) return;
    votes.set(id, (votes.get(id) || 0) + points);
    why.push({ code, id, points, detail: detail || null });
  };

  const vendor = vendorOf(cls.name, ctx.vendors);
  if (vendor && vendor.via !== 'cluster' && vendor.confidence !== 'low') {
    const where = VENDOR_KIND_TO_CATEGORY[vendor.kind] || 'system';
    return {
      category: where,
      score: VENDOR_POINTS,
      why: [{ code: 'vendor', id: where, points: VENDOR_POINTS,
        detail: { name: cls.name, vendor: vendor.vendor } }],
    };
  }

  for (const hit of classifyClassName(cls.name)) {
    add(hit.id, hit.points, 'class-name', { name: cls.name });
  }
  for (const hit of classifyString(cls.name)) {
    add(hit.id, hit.weak ? 1 : NAME_POINTS - 1, 'class-name', { name: cls.name });
  }

  const methods = selectClassificationMethods(cls, MAX_METHODS_PER_CLASS);
  let stringHits = 0;
  let apiHits = 0;
  for (const m of methods) {
    if (m.addr == null) continue;
    const range = ctx.program ? ctx.program.functionRange(m.addr) : null;
    if (!range) continue;
    // #5208: a method whose function end is unproven owns no bounded extent.
    // refsFrom/calleesOf treat a null upper bound as "scan to the query
    // limit", so the next function's strings/API calls would be adopted as
    // this method's classification evidence. Skip the extent-derived sources;
    // name/vendor evidence above is unaffected.
    const bounded = range.end != null;

    if (ctx.program && ctx.textOf && bounded && stringHits < 24) {
      for (const ref of ctx.program.refsFrom(range.start, range.end, 24)) {
        const text = ctx.textOf(ref.target);
        if (!text) continue;
        for (const hit of classifyString(text)) {
          add(hit.id, hit.weak ? 1 : STRING_POINTS, 'string', { text, sel: m.sel });
          stringHits++;
        }
        if (stringHits >= 24) break;
      }
    }
    if (ctx.program && ctx.symbols && bounded && apiHits < 16) {
      for (const callee of ctx.program.calleesOf(range.start, range.end, 12)) {
        const name = ctx.symbols.nameAt(callee.addr);
        if (!name) continue;
        const api = apiInfo(name);
        if (!api) continue;
        const feature = API_CATEGORY_TO_FEATURE[api.cat] ||
          BLOCK_FEATURE_TO_CATEGORY[FEATURE_OF_CATEGORY[api.cat]];
        if (!feature) continue;
        add(feature, API_POINTS, 'api', { name, api: api.id, sel: m.sel });
        apiHits++;
        if (apiHits >= 16) break;
      }
    }
  }

  let bestSpecific = null;
  let bestGeneric = null;
  for (const [id, points] of votes) {
    if (id === 'ui' || id === 'system') {
      if (!bestGeneric || points > bestGeneric.points) bestGeneric = { id, points };
    } else if (!bestSpecific || points > bestSpecific.points) {
      bestSpecific = { id, points };
    }
  }
  const best = bestSpecific && (bestSpecific.points >= 3 || !bestGeneric || bestSpecific.points >= bestGeneric.points)
    ? bestSpecific
    : (bestGeneric || bestSpecific);
  if (!best) return { category: 'unknown', score: 0, why: [] };
  return {
    category: best.id,
    score: best.points,
    why: why.filter((w) => w.id === best.id).slice(0, 6),
  };
}

function canonicalAddressKey(value) {
  if (typeof value === 'bigint') return value >= 0n ? value.toString() : null;
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? BigInt(value).toString() : null;
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!/^(?:\d+|0[xX][0-9a-fA-F]+)$/.test(text)) return null;
  try {
    const address = BigInt(text);
    return address >= 0n ? address.toString() : null;
  } catch {
    return null;
  }
}

export function buildAppMap(opts) {
  const o = opts || {};
  const fields = o.fields;
  const program = o.program;
  const symbols = o.symbols;

  const textByAddr = new Map();
  for (const s of o.strings || []) {
    if (typeof s?.text !== 'string') continue;
    const key = canonicalAddressKey(s?.addr);
    if (key != null) textByAddr.set(key, s.text);
  }
  const textOf = (addr) => {
    const key = canonicalAddressKey(addr);
    return key == null ? null : textByAddr.get(key) || null;
  };
  const ctx = { program, symbols, textOf, vendors: vendorsOf(fields) };

  const classes = [];
  if (fields && fields.classCount) {
    for (const c of fields.classes.values()) {
      const hit = classifyClass(c, ctx);
      const weight = (c.methods ? c.methods.length : 0) +
        (c.classMethods ? c.classMethods.length : 0);
      let calls = 0;
      if (program) {
        const methodsForCalls = [
          ...(c.methods || []),
          ...(c.classMethods || []),
        ].slice(0, 20);
        for (const m of methodsForCalls) {
          if (m.addr != null) calls += program.callCountOf(m.addr);
        }
      }
      classes.push({
        name: c.name,
        superName: c.superName,
        category: hit.category,
        categoryScore: hit.score,
        why: hit.why,
        methods: weight,
        fields: c.ivars ? c.ivars.length : 0,
        instanceSize: c.instanceSize,
        calls,
        addr: c.methods?.[0]?.addr ?? c.classMethods?.[0]?.addr ?? null,
        info: c,
      });
    }
  }

  const groups = new Map();
  for (const c of classes) {
    const id = c.category || 'unknown';
    if (!groups.has(id)) groups.set(id, { id, classes: [], methods: 0, fields: 0, calls: 0, score: 0 });
    const g = groups.get(id);
    g.classes.push(c);
    g.methods += c.methods;
    g.fields += c.fields;
    g.calls += c.calls;
    g.score += c.categoryScore;
  }

  const subsystems = [];
  for (const g of groups.values()) {
    if (g.id === 'unknown') continue;
    g.classes.sort((a, b) => (b.categoryScore + b.calls / 4 + b.methods / 8) -
      (a.categoryScore + a.calls / 4 + a.methods / 8));
    subsystems.push({
      id: g.id,
      label: categoryLabel(g.id),
      icon: CATEGORY_ICON[g.id] || CATEGORY_ICON.unknown,
      classes: g.classes,
      classCount: g.classes.length,
      methods: g.methods,
      fields: g.fields,
      calls: g.calls,
      score: g.score,
    });
  }
  subsystems.sort((a, b) => (b.score + b.calls / 2) - (a.score + a.calls / 2));

  const unknown = groups.get('unknown');
  return {
    subsystems,
    classes: classes.sort((a, b) => (b.calls + b.methods) - (a.calls + a.methods)),
    unclassified: unknown ? unknown.classes.length : 0,
    unclassifiedClasses: unknown ? unknown.classes.slice(0, 200) : [],
    classCount: classes.length,
    hasClasses: classes.length > 0,
  };
}

// The xref span must be the string's original UTF-8 byte extent (#5698).
// Producer contract (worker scanStrings): display text is control-escaped
// (`\t`/`\r`/`\n`), and the emitted byteLength is the raw run's extent. A
// non-escape display code point has a determined UTF-8 width (1..4 bytes by
// code-point range). An escape is ambiguous from the display alone — a real
// escaped control is 1 raw byte but a literal backslash+letter is 2 — so it
// counts 1..2. From the display text that gives a provable [minRaw, maxRaw]
// window; a carried byteLength outside it (or of the wrong type) is a
// forged/malformed authority and fails closed.
function producerByteExtentWindow(text) {
  let minRaw = 0;
  let maxRaw = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 0x5c && (text[i + 1] === 't' || text[i + 1] === 'r' || text[i + 1] === 'n')) {
      // Ambiguous from the display alone: a real escaped control is 1 raw
      // byte, a literal backslash+letter is 2. The window admits both so a
      // genuine producer extent is never rejected (#5698 completeness).
      minRaw += 1;
      maxRaw += 2;
      i++;
      continue;
    }
    const unit = text.codePointAt(i);
    if (unit > 0xffff) i++;
    // A non-escape decoded code point has a determined UTF-8 width: the
    // producer scanned raw UTF-8, so U+0020..U+007E came from 1 byte,
    // U+0080..U+07FF from 2, U+0800..U+FFFF from 3, astral from 4. Both
    // window edges take that exact width — a smaller claimed byteLength
    // (e.g. a truncated slice) must not become xref authority (#5698).
    const width = unit <= 0x7f ? 1 : unit <= 0x7ff ? 2 : unit <= 0xffff ? 3 : 4;
    minRaw += width;
    maxRaw += width;
  }
  return { minRaw, maxRaw };
}

// Returns the authoritative raw byte span, or null when the entry carries no
// provable extent (missing byteLength falls back to the provable minimum; a
// malformed/forged carried value gets no xref authority at all).
function toBigIntAddress(addr) {
  if (typeof addr === 'bigint') return addr >= 0n ? addr : null;
  if (typeof addr === 'number') return Number.isSafeInteger(addr) && addr >= 0 ? BigInt(addr) : null;
  if (typeof addr === 'string') {
    const text = addr.trim();
    if (/^(?:\d+|0[xX][0-9a-fA-F]+)$/.test(text)) {
      try {
        const v = BigInt(text);
        return v >= 0n ? v : null;
      } catch { return null; }
    }
  }
  return null;
}

function stringByteSpan(s) {
  if (typeof s?.text !== 'string') return null;
  const carried = s.byteLength;
  if (carried === undefined || carried === null) {
    const { minRaw } = producerByteExtentWindow(s.text);
    return minRaw > 0 ? minRaw : null;
  }
  if (typeof carried !== 'number' || !Number.isSafeInteger(carried) || carried <= 0) {
    return null;
  }
  const { minRaw, maxRaw } = producerByteExtentWindow(s.text);
  if (carried < minRaw || carried > maxRaw) return null;
  return carried;
}

export function buildStringMap(opts) {
  const o = opts || {};
  const program = o.program;
  const symbols = o.symbols;
  const groups = new Map();
  if (!program) return { subsystems: [], hasClasses: false, classCount: 0, byStrings: true };

  const sourceStrings = Array.isArray(o.strings) ? o.strings : Array.from(o.strings || []);
  const selectedStrings = [];
  if (sourceStrings.length <= MAX_STRINGS_TO_SCAN) {
    for (let i = 0; i < sourceStrings.length; i++) selectedStrings.push(sourceStrings[i]);
  } else {
    const head = Math.floor(MAX_STRINGS_TO_SCAN / 2);
    for (let i = 0; i < head; i++) selectedStrings.push(sourceStrings[i]);
    const tailSlots = MAX_STRINGS_TO_SCAN - head;
    const tailSize = sourceStrings.length - head;
    for (let i = 0; i < tailSlots; i++) {
      const idx = head + Math.min(tailSize - 1, Math.floor((i + 0.5) * tailSize / tailSlots));
      selectedStrings.push(sourceStrings[idx]);
    }
  }
  for (const s of selectedStrings) {
    const text = s?.text;
    if (typeof text !== 'string') continue;
    const hits = classifyString(text);
    if (!hits.length) continue;
    // The xref span is a virtual-address byte range (#5698): use the string's
    // authoritative raw byte extent; entries without one get no xref
    // authority rather than an over-inclusive display-derived span.
    const span = stringByteSpan(s);
    if (span == null) continue;
    const addr = toBigIntAddress(s.addr);
    if (addr == null) continue;
    const users = program.functionsReferencing(addr, BigInt(Math.min(span, 128)), 8);
    if (!users.length) continue;
    for (const hit of hits) {
      if (!groups.has(hit.id)) groups.set(hit.id, { id: hit.id, funcs: new Map(), score: 0 });
      const g = groups.get(hit.id);
      g.score += hit.weak ? 1 : 2;
      for (const u of users) {
        if (u.addr == null) continue;
        const key = u.addr.toString();
        if (!g.funcs.has(key)) {
          g.funcs.set(key, {
            addr: u.addr,
            name: symbols ? symbols.nameAt(u.addr) : null,
            samples: [],
          });
        }
        const f = g.funcs.get(key);
        if (f.samples.length < 3 && !f.samples.includes(s.text)) f.samples.push(s.text);
      }
    }
  }

  const subsystems = [];
  for (const g of groups.values()) {
    const funcs = Array.from(g.funcs.values());
    funcs.sort((a, b) => b.samples.length - a.samples.length);
    subsystems.push({
      id: g.id,
      label: categoryLabel(g.id),
      icon: CATEGORY_ICON[g.id] || CATEGORY_ICON.unknown,
      classes: [],
      functions: funcs.slice(0, 60),
      classCount: 0,
      methods: funcs.length,
      score: g.score,
      calls: 0,
    });
  }
  subsystems.sort((a, b) => (b.methods + b.score) - (a.methods + a.score));
  return { subsystems, hasClasses: false, classCount: 0, byStrings: true, unclassified: 0 };
}
