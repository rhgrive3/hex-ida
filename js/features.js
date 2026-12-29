/*
 * 「アプリのどの機能か」から関数を探すための入口。
 *
 * 関数が 1 万個あるバイナリで「この関数はデータをコピーしています」と言われても、
 * それがゲームのどこの処理なのかは分からない。逆から辿るしかない:
 *
 *   アプリの機能（ログイン・課金・ガチャ…）
 *     → その機能でしか出てこない言葉（文字列）
 *       → その言葉を使っている場所（既存の XREF）
 *         → その場所を含む関数
 *           → Semantic Model（この関数が何をしているか）
 *
 * 文字列は「人間が意味を込めた唯一の手がかり」なので、ここが一番効く。
 * ただし、これも推測でしかない。文字列が近くにあるからといって、その関数が
 * その機能そのものだとは限らない。UI ではそう言い切らないこと。
 */
import { pick } from './i18n.js';

/*
 * 機能ごとの手がかりになる言葉。
 *
 *   re    … 文字列の中にこれがあれば、その機能の手がかり
 *   weak  … よくある一般語。これだけでは弱いので、確からしさを下げる
 *
 * 日本語のアプリを想定して、日本語の語も入れている。
 * ここは「増やせば効く」表なので、遠慮なく足してよい。
 */
const FEATURES = [
  {
    id: 'login', ja: 'ログイン・アカウント', en: 'Login and accounts',
    re: /login|logout|signin|sign_in|sign-up|signup|account|auth(?!or)|oauth|token|password|passwd|credential|session|ログイン|ログアウト|アカウント|パスワード|認証|会員|引き継ぎ|連携/i,
  },
  {
    id: 'purchase', ja: '課金・購入', en: 'Purchases',
    re: /purchase|payment|billing|receipt|storekit|skproduct|transaction|subscription|restore|price|checkout|課金|購入|決済|レシート|支払|有料|ストア|石|ジェム|コイン/i,
  },
  {
    id: 'gacha', ja: 'ガチャ・抽選・報酬', en: 'Gacha and rewards',
    // REG-FEATURE-SOURCES: match resource-key words, not GADRewardedAd.
    re: /(?<![a-z0-9])(?:gacha|lottery|draw|reward|bonus|present|gift|loginbonus|received)(?![a-z0-9])|ガチャ|抽選|報酬|ボーナス|プレゼント|受け取|排出|確率|レア/i,
  },
  {
    id: 'save', ja: 'セーブ・データ保存', en: 'Save data',
    re: /save|savedata|autosave|(?<!in[\s_-])progress(?![\s_\\/-]*(?:bar|meter|view|indicator|hud|dialog))|checkpoint|userdefault|preference|realm|sqlite|\.db\b|セーブ|保存|データ|進行|記録/i,
  },
  {
    id: 'battle', ja: 'バトル・戦闘', en: 'Battle',
    re: /battle|combat|damage|attack|defen[cs]e|\bhp\b|\bmp\b|skill|buff(?!er)|debuff|critical|enemy|boss|バトル|戦闘|ダメージ|攻撃|防御|敵|ボス|スキル|必殺|勝利|敗北/i,
  },
  {
    id: 'character', ja: 'キャラクター・育成', en: 'Characters',
    re: /character|chara|hero|unit(?!y|test)|avatar|level_?up|exp\b|evolve|awaken|キャラ|ユニット|育成|レベル|経験値|進化|覚醒|強化/i,
  },
  {
    id: 'item', ja: 'アイテム・所持品', en: 'Items and inventory',
    re: /inventory|item_?id|equipment|equip|consume|material|アイテム|装備|所持|素材|消費|倉庫/i,
  },
  {
    id: 'quest', ja: 'クエスト・ステージ', en: 'Quests and stages',
    re: /quest|stage|(?<!per|sub|trans|ad|com|inter)mission|chapter|dungeon|area_?id|difficulty|クエスト|ステージ|ミッション|章|難易度|挑戦/i,
  },
  {
    id: 'social', ja: 'フレンド・ギルド・チャット', en: 'Social',
    re: /friend|guild|clan(?!g)|(?<!(?:third|first|second|1st|2nd|3rd)[\s_-])party|chat|message|mail|follow|フレンド|ギルド|チャット|メッセージ|メール|仲間/i,
  },
  {
    id: 'ranking', ja: 'ランキング・スコア', en: 'Ranking',
    re: /ranking|leaderboard|score|rank_?id|gamecenter|achievement|ランキング|スコア|順位|実績/i,
  },
  {
    id: 'network', ja: 'サーバー通信', en: 'Server communication',
    re: /https?:\/\/|api[/_.]|endpoint|\/v\d\/|request|response|websocket|grpc|json|maintenance|通信|サーバー|メンテナンス|接続/i,
  },
  {
    id: 'anticheat', ja: 'チート対策・改造検知', en: 'Anti-cheat',
    re: /cheat|jailbreak|jailbroken|cydia|frida(?!y)|substrate|tamper|integrity|debugger|emulator|root_?detect|不正|改造|チート|検知/i,
  },
  {
    id: 'ads', ja: '広告', en: 'Advertising',
    re: /admob|unityads|applovin|ironsource|adcolony|vungle|tapjoy|adjust(?:\.com|[\s_-]?(?:sdk|event|token|config|tracker|attribution|analytics))|appsflyer|firebase_?analytics|banner_?ad|interstitial|rewarded|広告/i,
  },
  {
    id: 'ui', ja: '画面・UI', en: 'Screens and UI',
    re: /viewcontroller|\bscene\b|screen|dialog|popup|button|canvas|prefab|画面|ボタン|ダイアログ|表示|タップ/i,
    weak: true,
  },
  {
    id: 'audio', ja: '音・BGM', en: 'Sound',
    re: /\bbgm\b|\bse_|sound|audio|volume|music|voice|音量|効果音|ボイス/i,
  },
  {
    id: 'tutorial', ja: 'チュートリアル', en: 'Tutorial',
    re: /tutorial|onboarding|guide_?step|first_?launch|チュートリアル|はじめて|案内/i,
  },
  {
    id: 'error', ja: 'エラー・通知', en: 'Errors and notices',
    re: /error|failed|failure|exception|invalid|timeout|retry|warning|エラー|失敗|できません|ください|通知|お知らせ/i,
    weak: true,
  },
  {
    id: 'settings', ja: '設定・オプション', en: 'Settings',
    re: /setting|config|option|preference|language|locale|notification|設定|オプション|言語|通知設定/i,
    weak: true,
  },
];

/** 実行エンジンの見当をつける（読み方がまるごと変わるので、先に伝えたい）。 */
const ENGINES = [
  { id: 'unity', re: /il2cpp|UnityEngine|libunity|mono_|Assembly-CSharp/i,
    ja: 'Unity 製の可能性が高いです。ゲームのロジックの大半は libil2cpp.so / UnityFramework 側にあり、この実行ファイルにはほとんど入っていないことがあります。',
    en: 'Looks like a Unity app; most game logic lives in the il2cpp binary, not here.' },
  { id: 'unreal', re: /UnrealEngine|\bUE4\b|FEngineLoop|\.uasset/i,
    ja: 'Unreal Engine 製の可能性が高いです。',
    en: 'Looks like an Unreal Engine app.' },
  { id: 'flutter', re: /flutter|dart_vm|libapp\.so/i,
    ja: 'Flutter 製の可能性が高いです。画面の処理は Dart 側にあります。',
    en: 'Looks like a Flutter app; the UI logic lives in Dart code.' },
  { id: 'rn', re: /react-?native|jsbundle|hermes/i,
    ja: 'React Native 製の可能性が高いです。画面の処理は JavaScript 側（jsbundle）にあります。',
    en: 'Looks like a React Native app; the UI logic lives in the JS bundle.' },
];

const NON_ASCII_RE = /[^\x00-\x7f]/;
const PURE_NON_ASCII_LITERAL_RE = /^[ぁ-んァ-ヶ一-龥ー々]+$/;
const JA_RE = /[ぁ-んァ-ヶ一-龥]/;
const WS_RE = /\s/;
const ALNUM_ONLY_RE = /^[A-Za-z0-9_]+$/;
const SYM_ONLY_RE = /^[\-_./\\%@#$*+]+$/;

function splitTopLevelAlternation(source) {
  const parts = [];
  let depth = 0;
  let inClass = false;
  let escaped = false;
  let start = 0;
  for (let i = 0; i < source.length; i++) {
    const c = source.charCodeAt(i);
    if (escaped) { escaped = false; continue; }
    if (c === 92) { escaped = true; continue; }
    if (inClass) {
      if (c === 93) inClass = false;
      continue;
    }
    if (c === 91) { inClass = true; continue; }
    if (c === 40) { depth++; continue; }
    if (c === 41) { if (depth > 0) depth--; continue; }
    if (c === 124 && depth === 0) {
      parts.push(source.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(source.slice(start));
  return parts;
}

function extractAsciiSource(re) {
  const parts = splitTopLevelAlternation(re.source);
  const asciiParts = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (PURE_NON_ASCII_LITERAL_RE.test(p)) continue;
    asciiParts.push(p);
  }
  return asciiParts.length ? asciiParts.join('|') : null;
}

const FEATURE_ASCII_RES = FEATURES.map((f) => {
  const src = extractAsciiSource(f.re);
  return src ? new RegExp(src, f.re.flags) : null;
});
function stripLookbehinds(source) {
  let out = '';
  let inClass = false;
  let escaped = false;
  for (let i = 0; i < source.length; i++) {
    const c = source.charCodeAt(i);
    if (escaped) { out += source[i]; escaped = false; continue; }
    if (c === 92) { out += source[i]; escaped = true; continue; }
    if (inClass) {
      out += source[i];
      if (c === 93) inClass = false;
      continue;
    }
    if (c === 91) { inClass = true; out += source[i]; continue; }
    if (source.startsWith('(?<!', i)) {
      let depth = 1;
      let lbClass = false;
      let lbEsc = false;
      let j = i + 4;
      for (; j < source.length && depth > 0; j++) {
        const ch = source.charCodeAt(j);
        if (lbEsc) { lbEsc = false; continue; }
        if (ch === 92) { lbEsc = true; continue; }
        if (lbClass) { if (ch === 93) lbClass = false; continue; }
        if (ch === 91) { lbClass = true; continue; }
        if (ch === 40) depth++;
        else if (ch === 41) depth--;
      }
      i = j - 1;
      continue;
    }
    out += source[i];
  }
  return out;
}

// Prefilter superset for pure-ASCII strings: strips lookbehinds so V8 Irregexp can use a faster
// automaton; every hit is still verified by FEATURE_ASCII_RES[i].
const ALL_FEATURES_ASCII_RE = new RegExp(
  FEATURE_ASCII_RES
    .filter(Boolean)
    .map((re) => `(?:${stripLookbehinds(re.source)})`)
    .join('|'),
  'i',
);
const ALL_FEATURES_RE = new RegExp(FEATURES.map((f) => `(?:${f.re.source})`).join('|'), 'i');
const ALL_ENGINES_RE = new RegExp(ENGINES.map((e) => `(?:${e.re.source})`).join('|'), 'i');

export function featureLabelOf(id) {
  const f = FEATURES.find((x) => x.id === id);
  return f ? pick(f.ja, f.en) : id;
}

/** 文字列 1 本が、どの機能の手がかりになるか。当てはまらなければ空。 */
export function classifyString(text) {
  if (typeof text !== 'string') return [];
  const s = text.trim();
  const len = s.length;
  if (len < 2) return [];
  const nonAscii = NON_ASCII_RE.test(s);
  if (len === 2 && (!nonAscii || !JA_RE.test(s))) return [];
  if (!(nonAscii ? ALL_FEATURES_RE.test(s) : ALL_FEATURES_ASCII_RE.test(s))) return [];
  const out = [];
  for (let i = 0; i < FEATURES.length; i++) {
    const f = FEATURES[i];
    const re = nonAscii ? f.re : FEATURE_ASCII_RES[i];
    if (re && re.test(s)) out.push({ id: f.id, weak: !!f.weak });
  }
  return out;
}

/** エンジンの見当。分からなければ null。 */
export function detectEngine(strings) {
  if (!strings) return null;
  let bestRank = ENGINES.length;
  let bestHit = null;
  for (const s of strings) {
    const text = s?.text;
    if (typeof text !== 'string') continue;
    if (!ALL_ENGINES_RE.test(text)) continue;
    for (let ei = 0; ei < bestRank; ei++) {
      const e = ENGINES[ei];
      if (e.re.test(text)) {
        bestRank = ei;
        bestHit = { id: e.id, note: pick(e.ja, e.en), sample: text, addr: s.addr };
        if (bestRank === 0) return bestHit;
        break;
      }
    }
  }
  return bestHit;
}

/*
 * 手がかりとしての「濃さ」。
 *
 * 意味のある単語が入った、ほどよい長さの文字列ほど当たりやすい。
 * 逆に、記号だらけ・極端に長い・型名らしきものは外れやすい。
 */
function strength(text, weak, knownPureAscii = false) {
  const s = String(text);
  let score = weak ? 0.35 : 0.6;
  if (s.length >= 6 && s.length <= 60) score += 0.15;
  if (!knownPureAscii && JA_RE.test(s)) score += 0.15;        // 日本語＝人が読む文言
  if (WS_RE.test(s)) score += 0.05;                          // 単語ではなく文
  if (ALNUM_ONLY_RE.test(s) && s.length < 8) score -= 0.1;
  if (SYM_ONLY_RE.test(s)) score -= 0.3;
  if (s.length > 120) score -= 0.2;
  return Math.max(0.1, Math.min(0.95, score));
}

function featureRetentionLimit(value, fallback = 200) {
  if (value == null) return fallback;
  if (typeof value === 'boolean') throw new TypeError('perFeature must be a non-negative finite number');
  if (typeof value === 'string' && !value.trim())
    throw new TypeError('perFeature must be a non-negative finite number');
  if (typeof value !== 'number' && typeof value !== 'string')
    throw new TypeError('perFeature must be a non-negative finite number');
  const requested = Number(value);
  if (!Number.isFinite(requested)) {
    throw new TypeError('perFeature must be a non-negative finite number');
  }
  return Math.max(0, Math.floor(requested || 0));
}

function insertSorted(list, addr, text, score, limit) {
  if (limit <= 0) return;
  if (list.length >= limit && score <= list[limit - 1].score) {
    return;
  }
  let low = 0, high = list.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (list[mid].score < score) {
      high = mid;
    } else {
      low = mid + 1;
    }
  }
  list.splice(low, 0, { addr, text, score });
  if (list.length > limit) {
    list.pop();
  }
}

function classifyAndInsert(addr, text, buckets, limit, counts = null) {
  const s = text.trim();
  const len = s.length;
  if (len < 2) return;
  const nonAscii = NON_ASCII_RE.test(s);
  if (len === 2 && (!nonAscii || !JA_RE.test(s))) return;
  if (!(nonAscii ? ALL_FEATURES_RE.test(s) : ALL_FEATURES_ASCII_RE.test(s))) return;
  let strongScore = -1;
  let weakScore = -1;
  for (let i = 0; i < FEATURES.length; i++) {
    const f = FEATURES[i];
    const re = nonAscii ? f.re : FEATURE_ASCII_RES[i];
    if (!re || !re.test(s)) continue;
    let score;
    if (f.weak) {
      if (weakScore < 0) weakScore = strength(text, true, !nonAscii);
      score = weakScore;
    } else {
      if (strongScore < 0) strongScore = strength(text, false, !nonAscii);
      score = strongScore;
    }
    if (counts) counts[i]++;
    insertSorted(buckets[i], addr, text, score, limit);
  }
}

/**
 * 文字列の一覧を機能ごとに束ねる。
 *
 * @param {Array} strings  [{addr, text}] — worker が拾ったもの
 * @param {number} perFeature 機能あたりの上限
 * @param {object} [options]
 */
export function groupByFeature(strings, perFeature = 200, options = {}) {
  const limit = featureRetentionLimit(perFeature);
  if (limit <= 0) return [];
  const buckets = FEATURES.map(() => []);
  const signal = options?.signal || null;

  // Evaluate every matching string. The limit is a retention bound, not an
  // evaluation bound: a late strong hit must be able to evict an early weak hit.
  for (const s of strings || []) {
    if (signal?.aborted) break;
    if (typeof s?.text !== 'string') continue;
    classifyAndInsert(s.addr, s.text, buckets, limit);
  }

  const out = [];
  for (let i = 0; i < FEATURES.length; i++) {
    const list = buckets[i];
    if (!list.length) continue;
    const f = FEATURES[i];
    out.push({ id: f.id, label: pick(f.ja, f.en), items: list });
  }
  out.sort((a, b) => b.items.length - a.items.length);
  return out;
}

/**
 * Asynchronously classify features and engine across chunks, yielding to event loop.
 */
export async function classifyFeaturesAndEngineAsync(strings, options = {}) {
  const limit = featureRetentionLimit(options.perFeature ?? 200);
  const signal = options.signal || null;
  const requestedChunkSize = options.chunkSize;
  const chunkSize = typeof requestedChunkSize === 'number' && Number.isFinite(requestedChunkSize)
    ? Math.max(100, Math.min(5000, Math.floor(requestedChunkSize)))
    : 1000;
  const buckets = FEATURES.map(() => []);
  let detectedEngine = null;
  let detectedEngineRank = ENGINES.length;

  const metadata = [
    { id: '__objc_classname', label: pick('Objective-C クラス名', 'Objective-C class names'), items: [], matched: 0 },
    { id: '__objc_methname', label: pick('メソッド表に同名のセレクタあり', 'Selector names found in method metadata'), items: [], matched: 0 },
    { id: '__objc_methname_unverified', label: pick('__objc_methname のその他の文字列（用途未確認）', 'Other __objc_methname strings (unverified)'), items: [], matched: 0 },
  ];
  const counts = FEATURES.map(() => 0);
  const scanner = options.scanner;
  const total = strings?.length || 0;
  let count = 0;
  let batch = [];
  for (let i = 0; i < total; i++) {
    if (signal?.aborted) break;
    if (i > 0 && i % chunkSize === 0) {
      if (scanner) scanner.append(batch, i - batch.length, counts);
      batch = [];
      if (typeof options.onProgress === 'function') options.onProgress(i, total);
      await new Promise((r) => setTimeout(r, 0));
      if (signal?.aborted) break;
    }
    const s = strings[i];
    // Preserve original row numbers for the engine's retained indices.
    if (scanner) batch.push(null);
    if (typeof s?.text !== 'string') continue;
    const section = s.region?.section ?? s.section;
    const group = section === metadata[0].id ? metadata[0] : section === metadata[1].id
      ? (options.methodNames?.has(s.text) ? metadata[1] : metadata[2]) : null;
    if (group) {
      group.matched++;
      if (group.items.length < limit) group.items.push({ text: s.text, addr: s.addr });
      continue;
    }
    count++;
    if (scanner) { batch[batch.length - 1] = s; continue; }
    if (detectedEngineRank > 0 && ALL_ENGINES_RE.test(s.text)) {
      for (let ei = 0; ei < detectedEngineRank; ei++) {
        const e = ENGINES[ei];
        if (e.re.test(s.text)) {
          detectedEngine = { id: e.id, note: pick(e.ja, e.en), sample: s.text, addr: s.addr };
          detectedEngineRank = ei;
          break;
        }
      }
    }
    if (limit <= 0) continue;
    classifyAndInsert(s.addr, s.text, buckets, limit, counts);
  }

  if (scanner && batch.length && !signal?.aborted) scanner.append(batch, total - batch.length, counts);
  const result = scanner ? scanner.finish(strings) : {
    engine: detectedEngine,
    features: FEATURES.map((f, i) => ({ id: f.id, label: pick(f.ja, f.en), items: buckets[i] }))
      .filter(f => f.items.length),
  };
  if (scanner && limit < 200) {
    for (const f of result.features) f.items.length = Math.min(f.items.length, limit);
    result.features = result.features.filter(f => f.items.length);
  }
  for (const f of result.features) f.matched = counts[FEATURES.findIndex(x => x.id === f.id)];
  result.features.sort((a, b) => b.matched - a.matched);
  return { ...result, count, metadata: metadata.filter(f => f.items.length) };
}

// Presentation only. WASM returns feature ordinals and a one-based engine.
export function featureIdAt(index) { return FEATURES[index].id; }
export function engineLabelAt(index) {
  const e = ENGINES[index];
  return { id: e.id, note: pick(e.ja, e.en) };
}
