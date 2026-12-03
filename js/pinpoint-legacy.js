/*
 * 特定 — 「選ぶだけで、それが 1 個に決まる」ための層。
 *
 * これまでの流れはこうだった。
 *
 *     目的を選ぶ → 候補が 40 個出る → 上から順に開いて自分で確かめる
 *
 * これでは「解析できる人」しか使えない。40 個の中から選べる人は、そもそも
 * このツールを必要としていない。だからここでは流れをひっくり返す。
 *
 *     目的を選ぶ → **これです** と 1 個出す → なぜそう言えるかを全部見せる
 *
 * 1 個に決めるには、候補を並べるだけでは足りない。決め手が要る。
 * 決め手は次の 3 つで、どれもバイナリから直接取れる。
 *
 *   1. クラス表に残っている **値の名前・型・位置**（_hp / 4 バイト整数 / +0x20）
 *   2. その名前と位置の対応を、**アクセサを逆アセンブルして確かめる**
 *      -[BattleManager hp] が本当に [x0, #0x20] を読んで返しているか
 *   3. その位置を **読んで・計算して・書き戻している** 場所が実在するか
 *
 * 1 だけなら「表にそう書いてある」に過ぎない。2 と 3 が付いて初めて
 * 「命令がそう動いている」と言える。ここまでやると、確率は 12% から 99.9% に跳ねる。
 * その計算は evidence.js、確かめる作業は verify.js が持っている。
 *
 * そして決着が付かなかったときは、**付かなかったと言う**。
 * 上位 2 つが拮抗しているなら「この 2 つのどちらかです」と出して、
 * 何を確かめれば決まるかまで書く。適当に 1 位を選んで断言することはしない。
 *
 * 日本語は作らない。返すのは構造と、掛け算の内訳だけ。
 */
import { analyzeCryptoInsnDensity } from './analysis/crypto-entropy.js';
import { scanArm64RmwFields, classifyArm64Behavior, inferArm64Abi, fingerprintArm64Func } from './analysis/wasm-suite.js';
import {
  matchField, typeFits, accessorKind, matchText, matchName, normalizeFieldName, fieldRole,
  extractCallableLeaf, numericSymbolRole, dedupeFunctionCandidates,
} from './goals.js';
import { extractCandidateReasons, recordPinpointEvidence } from './analysis/pinpoint-evidence-store.js';
import { evidence, exclusiveLR, rarityLR, EXCLUSIVE_MAX_STRINGS, fuse, decide, explain, starsOf, VERDICT, verdictRank } from './evidence.js';
import { verifyAccessor, verifyFunctionHandlesField, selfRegisters } from './verify.js';
import { findValueUpdates, constantComparisons, stripHeavyIrRefs } from './dataflow.js';
import { plainFieldName } from './fields.js';
import { isCxxMemberField } from './analysis/cxx/member-index.js';
import { composePinpointFields } from './pinpoint-fields.js';
import { vendorsOf, vendorOf, vendorConflicts } from './vendors.js';
import { evidenceFor as shapeEvidenceFor, byGoal as shapesByGoal } from './shapes.js';
import { describePurpose, changeAt } from './purpose.js';
import { collectCxxRttiGoalSeeds } from './analysis/cxx/rtti-goal-seeder.js';
import { expandVaLocalityCoreFunctions } from './analysis/va-locality-expander.js';

const STRINGS_BY_FN_CACHE = new WeakMap();
function getCachedStringsByFunction(program, strings) {
  if (!program || typeof program.collectStringsByFunction !== 'function' || !Array.isArray(strings) || strings.length === 0) {
    return null;
  }
  const hit = STRINGS_BY_FN_CACHE.get(program);
  if (hit && hit.stringsRef === strings && hit.stringsLen === strings.length) return hit.map;
  const map = program.collectStringsByFunction(strings);
  STRINGS_BY_FN_CACHE.set(program, { stringsRef: strings, stringsLen: strings.length, map });
  return map;
}

/* 目的 → 地図の部品。クラスの担当が目的と合っているかを見るために使う。 */
const GOAL_TO_CATEGORY = {
  hp: ['battle', 'character'],
  attack: ['battle', 'character'],
  defense: ['battle', 'character'],
  damage: ['battle'],
  money: ['purchase', 'item'],
  gacha: ['gacha'],
  purchase: ['purchase'],
  login: ['login'],
  ads: ['ads'],
  save: ['save'],
  network: ['network'],
  score: ['ranking'],
  level: ['character'],
  stamina: ['character', 'battle'],
  item: ['item'],
  anticheat: ['anticheat'],
  speed: ['character', 'battle'],
  cooldown: ['battle', 'character'],
  crypto: ['anticheat', 'save', 'network'],
};

const MAX_CANDIDATES = 400;      // 証拠を組むところまで進める数
/*
 * 名前が完全一致した候補があるときでも、語並び・語彙の一致だけの候補を
 * 後ろへ足す上限。大きいクラス表でも候補が爆発しないための歯止め。
 */
const MAX_LEXICAL_RESCUE = 64;
/*
 * 完全一致の枠（askedByName）と、後ろへ足した語並び・語彙の recall lane を
 * 別レーンとして扱う比較子。完全一致は必ず recall lane より前に置く。
 * recall lane が完全一致を押しのけると、名前で探した人へ名前の違う値を
 * 返すという元の不具合に戻ってしまうため（実測で exact 198/200 → 182/200）。
 * recall lane が無い通常時は、従来どおり fusion だけで並ぶ。
 */
const byRecallLane = (a, b) => ((a.recallLane ? 1 : 0) - (b.recallLane ? 1 : 0))
  || (b.fusion.logOdds - a.fusion.logOdds)
  || ((b.fusion.rawLogOdds ?? b.fusion.logOdds) - (a.fusion.rawLogOdds ?? a.fusion.logOdds))
  || (a.source === 'cxx' || b.source === 'cxx'
    ? Number(a.source === 'cxx') - Number(b.source === 'cxx') || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
    : 0);
const VERIFY_ROUND = 4;          // 1 巡で逆アセンブルする候補の数
const MAX_ROUNDS = 3;            // 決着が付くまで、最大この回数まで粘る
/*
 * P4: field 経路でのみ trusted 2-group（metadata+structural）の likely を許可する。
 * location（pinpointLocation / maxVerdict=likely の経路）と function 経路には
 * この opts を渡さない。field 専用の例外を location へ誤適用しないこと。
 */
const FIELD_LIKELY_OPTS = Object.freeze({ allowTrustedTwoGroup: true });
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

function resultLimit(value, fallback = 12) {
  if (value == null) return fallback;
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

/**
 * 目的から、値（フィールド）を 1 個に決める。
 *
 * @param {object} opts
 *   goal        目的（goals.js）
 *   fields      FieldIndex（クラスとフィールド）
 *   program     ProgramIndex
 *   symbols     SymbolIndex
 *   strings     [{addr, text}]
 *   map         buildAppMap の結果（クラスの担当。なくてもよい）
 *   analyze     async (addr, end) => model   逆アセンブル（なければ検証なしで返す）
 *   scanAccess  async (list) => Map          位置ごとの読み書き箇所（なくてもよい）
 *   isCancelled () => boolean
 *   onProgress  ({phase, done, all}) => void
 * @returns {object} 決着つきの結果
 */
export async function pinpointField(opts) {
  const o = opts || {};
  const goal = o.goal;
  const fields = composePinpointFields(o.fields, o.cxxFields);
  const progress = o.onProgress || (() => {});
  const cancelled = o.isCancelled || (() => false);

  const empty = {
    goal, kind: 'field', verdict: VERDICT.NONE, top: null, runnerUp: null,
    candidates: [], universe: 0, missing: ['no-class-table'], checked: 0, changeSites: [],
  };
  if (!goal || !fields || !fields.classCount) return empty;

  /* ── 1. クラスごとの前提を作る ──────────────────────────
     値そのものではなく「その値を持っているクラス」が目的に合っているか。
     これは値の名前とは独立した証拠なので、あとで別の系統として数えられる。 */

  progress({ phase: 'collect', done: 0, all: 1 });
  const categoryOf = new Map();
  if (o.map && o.map.classes) {
    for (const c of o.map.classes) categoryOf.set(c.name, c);
  }
  const wantCategories = Object.hasOwn(GOAL_TO_CATEGORY, goal.id) ? GOAL_TO_CATEGORY[goal.id] : [];

  // その目的の文字列を参照しているクラス（実際の参照関係から）
  const classStringHits = classesReferencingGoalStrings(goal, o);

  /*
   * どのクラスが「組み込んだ SDK のもの」かを、このバイナリ自身から学ぶ。
   * ゲーム本体が C++ のアプリでは、名前が残っているのが広告 SDK だけになるので、
   * これをやらないと「所持金 ＝ 広告報酬の数」を自信満々で答えてしまう。
   */
  const vendors = vendorsOf(fields);

  /* ── 2. 候補を集める ───────────────────────────────────
     名前が当たった値だけでなく、「目的に合うクラスが持っている数値」も拾う。
     名前が消されている／英語でない場合でも取りこぼさないため。 */

  let universe = 0;
  const raw = [];
  for (const cls of fields.classes.values()) {
    const ctx = classContext(cls, goal, categoryOf, classStringHits, vendors);
    for (const iv of cls.ivars || []) {
      universe++;
      const cxx = isCxxMemberField(iv, cls);
      if ((cls.source === 'cxx' || iv.source === 'cxx') && !cxx) continue;
      const nameHit = cxx && iv.anonymous ? null : matchField(goal, iv.name);
      const propHit = iv.property ? matchField(goal, iv.property.name) : null;
      const fit = typeFits(goal, iv.type);
      if (!cxx && fit === 'conflict' && !nameHit && !propHit) continue;
      // 名前も当たらず、クラスの担当も違うなら、証拠が 1 つもないので候補にしない
      if (!cxx && !nameHit && !propHit && !ctx.categoryHit && !ctx.nameHit) continue;
      raw.push({ cls, iv, nameHit, propHit, fit, ctx });
    }
  }
  if (!raw.length) {
    return Object.assign({}, empty, { universe, missing: ['no-match'] });
  }

  /* ── 3. 証拠を組んで、いったん並べる（ここまで逆アセンブルなし）── */

  let candidates = raw.map((r) => buildFieldCandidate(r, goal));

  /*
   * 打ち込まれた名前と、そっくり同じ名前の値があったなら、話はそこで終わっている。
   *
   * これを別枠にしないと、名前がぴたり一致している値が、
   * 「クラスの担当が合っている・兄弟の値が多い・アクセサがある」を寄せ集めた
   * 別の値に負ける。実測では `allowConcurrentAssetResourceLoadingRequests` を
   * 探しているのに `_requestTimeout` を**確定と言い切って**いた。
   * 名前で探した人に、名前が違うものを返してはいけない。
   */
  /*
   * 打ち込まれた名前とそっくり同じ名前の値（askedByName）は、いちばん強い
   * 手がかりなので先頭に置く。
   *
   * ただし「完全一致が 1 つでもあれば、それ以外を全部捨てる」と、
   * remembered / partial query — 正解が `totalWaitTime` なのに "wait time" と
   * 打つ、のような場合 — で、正解がただの語並び一致（askedBySequence）だったときに
   * 候補から丸ごと消える。実測（実バイナリ 3 本の partial query）では not-found が
   * すべてこの 1 経路だった。
   *
   * そこで完全一致の枠は残したまま、語並び・語彙の一致だけの候補を bounded に
   * 後ろへ足す。ただし recall lane は別レーンとして扱い、完全一致の枠より
   * 後ろにしか並ばない（byRecallLane）。
   *
   * 完全一致が無い場合は従来どおり、語並び・語彙の一致へ絞る。
   * 「fcm token」のような具体的な入力を、汎用語彙の「token」だけが一致する
   * verified getter に負けさせない。語順が連続していればより強い証拠になるが、
   * `cachedFCMToken` のように別の語を挟む名前も literal family として残す。
   */
  const byName = candidates.filter((c) => c.askedByName);
  let asked;
  if (byName.length) {
    const exactKeys = new Set(byName.map((c) => c.key));
    const lexical = candidates
      .filter((c) => !exactKeys.has(c.key) && (c.askedBySequence || c.askedByWords))
      .sort((a, b) => (Number(b.askedBySequence) - Number(a.askedBySequence))
        || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
      .slice(0, MAX_LEXICAL_RESCUE);
    asked = byName.concat(lexical);
    // このレーンの候補は、完全一致を押しのけない印を付ける。
    for (const c of lexical) c.recallLane = true;
  } else {
    asked = candidates.filter((c) => c.askedBySequence || c.askedByWords);
  }
  const narrowed = asked.length > 0 && (asked.length < candidates.length || asked.length < universe);
  if (asked.length) {
    const keys = new Set(asked.map((c) => c.key));
    // Anonymous C++ fields keep their binary identity even when their names
    // cannot answer an intent. They share the deterministic ranked lattice.
    const structural = candidates.filter((c) => c.source === 'cxx' && !keys.has(c.key));
    for (const c of structural) c.recallLane = true;
    candidates = asked.concat(structural);
  }

  /*
   * 事前オッズは「絞り込んだあとの候補数」から。完全一致の枠があるときは、
   * 打ち込まれた名前にどれだけ狭まったか（＝完全一致の数）を引き継ぐ。
   * これで足した recall lane が既存の完全一致クエリの確率を押し下げない。
   */
  const priorCandidates = narrowed
    ? Math.max(1, byName.length || asked.length)
    : universe;

  // 事前オッズは「値の総数」から。2 万個あるなら 1/20000 から始める。
  for (const c of candidates) c.fusion = fuse(c.evidence, { candidates: priorCandidates });
  candidates.sort(byRecallLane);
  let ranked = candidates.slice(0, MAX_CANDIDATES);
  let result = decide(ranked, FIELD_LIKELY_OPTS);

  /* ── 4. 決着が付くまで、上位を実際に逆アセンブルして確かめる ──
     ここがこのツールの新しいところ。候補を並べて終わりにしない。 */

  let checked = 0;
  const diagnostics = [];
  if (o.analyze) {
    const verified = new Set();
    let aborted = false;
    for (let round = 0; round < MAX_ROUNDS; round++) {
      if (aborted || result.verdict === VERDICT.CONFIRMED) break;
      if (cancelled() || spent(o)) break;
      /*
       * recall lane の候補は metadata-only のままにする。語並び・語彙の一致は
       * 「ユーザーがどちらの部分一致を意図したか」を逆アセンブルでは証明できない
       * ため、そこへ expensive な verify を広げない（実測で candidate recall を
       * 上げながら analyze 呼び出しは 152→100 に減る）。verify は元からの
       * 完全一致候補だけに当てる。
       */
      const pool = ranked.filter((c) => c.source !== 'cxx' && !verified.has(c.key) && !c.recallLane);
      const seqTargets = pool.filter((c) => c.askedBySequence);
      const otherTargets = pool.filter((c) => !c.askedBySequence);
      const targets = seqTargets.concat(otherTargets).slice(0, VERIFY_ROUND);
      if (!targets.length) break;

      const dirty = [];
      for (let i = 0; i < targets.length; i++) {
        if (cancelled() || spent(o)) break;
        progress({ phase: 'verify', done: checked, all: checked + targets.length - i });
        const c = targets[i];
        verified.add(c.key);
        const beforeLen = c.evidence.length;
        try {
          /*
           * アクセサを読むのは 2 命令ぶんなので全員に対してやるが、
           * クラスのメソッドを何本も読むのは重い。それは上位 2 つだけにする。
           * 3 位以下を深追いしても、決着には効かないので。
           */
          const rankIdx = ranked.indexOf(c);
          const allowDeep = rankIdx < 4 || (Boolean(c.askedBySequence) && rankIdx < 12);
          await verifyCandidate(c, goal, o, { deep: allowDeep }, fields);
        } catch (err) {
          if (isCancellationError(err)) {
            aborted = true;
            diagnostics.push({ phase: 'verify-field', key: c.key, cancelled: true, message: String(err?.message || err) });
            break;
          }
          diagnostics.push({ phase: 'verify-field', key: c.key, message: String(err?.message || err) });
        }
        if (c.evidence.length !== beforeLen) dirty.push(c);
        checked++;
      }
      if (dirty.length) {
        for (const c of dirty) c.fusion = fuse(c.evidence, { candidates: priorCandidates });
        ranked.sort(byRecallLane);
        result = decide(ranked, FIELD_LIKELY_OPTS);
      }
    }
  }

  /* ── 5. 「どこを変えればいいか」まで出す ────────────────
     値が決まっただけでは足りない。触っている場所が分かって初めて次に進める。 */

  let changeSites = [];
  const top = result.top;
  if (top && top.source !== 'cxx' && o.scanAccess && !cancelled()) {
    try {
      changeSites = await collectChangeSites(top, o, fields);
    } catch { changeSites = []; }
  } else if (top) {
    changeSites = top.sites || [];
  }

  for (const c of ranked) {
    c.probability = c.fusion.probability;
    c.stars = starsOf(c.fusion.probability, c === top ? result.verdict : null);
    c.why = explain(c.fusion);
  }

  return {
    goal, kind: 'field',
    verdict: result.verdict,
    top: result.top || null,
    runnerUp: result.runnerUp || null,
    margin: result.margin,
    marginRatio: result.marginRatio,
    missing: result.missing,
    candidates: ranked.slice(0, resultLimit(o.limit, 12)),
    universe,
    checked,
    changeSites,
    ...(diagnostics.length ? { diagnostics } : {}),
  };
}

/* ── クラスの前提 ────────────────────────────────────────── */

function classContext(cls, goal, categoryOf, classStringHits, vendors) {
  const cxx = cls.source === 'cxx';
  const info = cxx ? null : categoryOf.get(cls.name) || null;
  const wanted = Object.hasOwn(GOAL_TO_CATEGORY, goal.id) ? GOAL_TO_CATEGORY[goal.id] : [];
  const nameHit = cxx && cls.classIdentity?.kind !== 'named' ? null : matchText(goal, cls.name);
  // 同じクラスに、その目的の仲間の値がいくつあるか（hp があるクラスには attack もある）
  let siblings = 0;
  for (const iv of cls.ivars || []) {
    const ivHit = (!cxx || !iv.anonymous) && matchField(goal, iv.name);
    const prHit = iv.property ? matchField(goal, iv.property.name) : null;
    if (ivHit || prHit) siblings++;
  }
  // その目的の言葉を含むメソッドが、このクラスにあるか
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
    strings: cxx ? 0 : classStringHits.get(cls.name) || 0,
    vendor,
    // 広告 SDK の値を「ゲームの所持金」として答えないための印
    vendorConflict: vendorConflicts(goal.id, vendor),
  };
}

/** その目的の文字列を、実際に参照しているクラス。参照関係から数える（推測しない）。 */
function classesReferencingGoalStrings(goal, o) {
  const out = new Map();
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

/* ── 候補 1 つぶんの証拠 ─────────────────────────────────── */

function isPointerFieldType(type) {
  if (!type) return false;
  const kind = type.kind;
  return kind === 'pointer' || kind === 'object' || kind === 'cstring' ||
    kind === 'class' || kind === 'selector' || kind === 'block';
}

function buildFieldCandidate({ cls, iv, nameHit, propHit, fit, ctx }, goal) {
  const ev = [];
  const cxx = isCxxMemberField(iv, cls);

  /* 名前 — いちばん直接的だが、これだけでは確定にしない（evidence.js が上限を掛ける） */
  const isPreset = !!(goal && goal.isPreset);
  const prop = iv.property || null;
  const pm = propHit !== undefined ? propHit : (prop ? matchField(goal, prop.name) : null);
  const primaryNameHit = (!nameHit || (!isPreset && pm && pm.literal && pm.exact && !(nameHit.literal && nameHit.exact)))
    ? (pm || nameHit)
    : nameHit;
  const primaryName = primaryNameHit === pm && prop ? prop.name : iv.name;
  if (primaryNameHit) {
    /*
     * 打ち込まれた名前と、変数の名前が、そっくりそのまま同じ。
     * 探しものの名前を知っている人が名前で探しているのだから、
     * これ以上の手がかりは無い。語彙ごしの一致とは別格に扱う。
     * プリセット選択（goal.isPreset）はラベル文字のリテラル一致にしない。
     */
    if (!isPreset && primaryNameHit.literal && primaryNameHit.exact) {
      ev.push(evidence('field-name-asked', 1, { name: primaryName, term: primaryNameHit.term }));
    } else if (!isPreset && primaryNameHit.literal && primaryNameHit.sequence) {
      ev.push(evidence('field-name-contains', 1, { name: primaryName, term: primaryNameHit.term }));
    } else if (!isPreset && primaryNameHit.literal && primaryNameHit.words) {
      ev.push(evidence('field-name-words', 1, { name: primaryName, term: primaryNameHit.term }));
    } else if (primaryNameHit.exact) ev.push(evidence('field-name-exact', primaryNameHit.score, { name: primaryName, term: primaryNameHit.term }));
    else if (primaryNameHit.score >= 0.6) ev.push(evidence('field-name-strong', primaryNameHit.score, { name: primaryName, term: primaryNameHit.term }));
    else ev.push(evidence('field-name-weak', Math.max(0.3, primaryNameHit.score), { name: primaryName, term: primaryNameHit.term }));
  }
  const askedByName = !isPreset && !!((nameHit && nameHit.literal && nameHit.exact) || (pm && pm.literal && pm.exact));
  const askedBySequence = !isPreset && !!((nameHit && nameHit.literal && nameHit.sequence) || (pm && pm.literal && pm.sequence));
  const askedByWords = !isPreset && !!((nameHit && nameHit.literal && nameHit.words) || (pm && pm.literal && pm.words));

  /*
   * プロパティとして宣言された名前。ivar 名とは別の場所に書いてあるので、
   * 名前が 2 通り取れることになる（`_a1` のように ivar 名が潰されていても拾える）。
   */
  if (prop) {
    if (pm) {
      ev.push(evidence('property-name', pm.score, {
        name: prop.name, term: pm.term, ivar: iv.name,
      }));
    }
    const pfit = typeFits(goal, prop.type || iv.declaredType);
    if (pfit === 'fit') ev.push(evidence('type-declared', 1, { type: prop.type }));
    else if (pfit === 'conflict' && !nameHit && !pm) {
      ev.push(evidence('type-conflict', 1, { type: prop.type }));
    }
  }

  /* 宣言された型 */
  if (fit === 'fit') ev.push(evidence('type-numeric', 1, { type: iv.type }));
  else if (fit === 'conflict') ev.push(evidence('type-conflict', 1, { type: iv.type }));
  if (iv.size && iv.size <= 8 && fit !== 'conflict' && !isPointerFieldType(iv.type)) {
    ev.push(evidence('size-fits', 0.6, { size: iv.size }));
  }

  /* まわり — 値の名前とは独立した手がかり */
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
  /*
   * 組み込んだ SDK のクラスなら、ここで打ち消す。
   * 名前がどれだけ完璧に一致していても、それはゲームの値ではない。
   */
  if (ctx.vendorConflict && (!askedByName || isPreset)) {
    const sure = ctx.vendor.confidence === 'high';
    ev.push(evidence(sure ? 'third-party-class' : 'library-prefix-class', 1, {
      className: cls.name, vendor: ctx.vendor.vendor, kind: ctx.vendor.kind,
      via: ctx.vendor.via, classes: ctx.vendor.classes || null,
    }));
  }

  /* アクセサが実在するか（名前の話。中身は verifyCandidate で確かめる） */
  const accessors = findAccessors(cls, iv);
  if (accessors.getter || accessors.setter) {
    ev.push(evidence('accessor-name', accessors.getter && accessors.setter ? 1 : 0.7, {
      getter: accessors.getter ? accessors.getter.sel : null,
      setter: accessors.setter ? accessors.setter.sel : null,
      className: cls.name,
    }));
  }

  // Reuse proven accesses only when there is an independent intent match.
  // Unnamed members retain structural provenance without a semantic claim.
  if (cxx && !iv.anonymous && !iv.conflict && (nameHit || pm || ctx.nameHit || ctx.categoryHit)) {
    ev.push(evidence('access-verified', 1, {
      className: cls.name, offset: iv.offset, size: iv.size,
      provenance: iv.provenance,
      source: 'cxx', loads: iv.readCount, stores: iv.writeCount,
    }));
  }

  return {
    key: cxx ? iv.key : cls.name + '#' + iv.offset + '#' + iv.name,
    kind: 'field',
    className: cls.name,
    ...(cxx ? {
      source: 'cxx', classIdentity: iv.classIdentity,
      owningClassIdentity: iv.classIdentity,
      fieldName: iv.anonymous ? null : iv.name, memberName: iv.anonymous ? null : iv.name,
      anonymous: iv.anonymous, syntheticName: iv.anonymous ? iv.name : null,
      provenance: iv.provenance,
      recoveredType: iv.recoveredType,
      width: iv.size,
    } : {}),
    field: iv,
    plain: plainFieldName(iv.name),
    normalized: normalizeFieldName(iv.name),
    role: fieldRole(iv.name),
    offset: iv.offset,
    size: iv.size,
    type: iv.type,
    instanceSize: cls.instanceSize,
    superName: cls.superName || null,
    accessors,
    context: ctx,
    // 打ち込まれた名前そのものだったか（pinpointField が別枠にするための印）
    askedByName,
    askedBySequence,
    askedByWords,
    evidence: ev,
    verifications: [],
    sites: [],
    verified: false,
    fusion: null,
  };
}

/**
 * そのクラスの中から、その値の getter / setter を名前で探す。
 *
 * プロパティの表があるなら、そこに書かれているアクセサ名を優先する
 * （`@property(getter=isReady)` のような別名まで正しく拾えるため）。
 * なければ ivar 名から素直に組み立てる。
 */
function findAccessors(cls, iv) {
  const out = { getter: null, setter: null };
  const prop = iv.property || null;
  const wantGet = prop ? prop.getter : null;
  const wantSet = prop ? prop.setter : null;
  const methods = cls.methods || [];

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

/* ── 検証（ここだけ逆アセンブルが走る） ──────────────────── */

/**
 * 候補 1 つを、実際に命令まで読んで確かめる。
 *
 *   1. getter / setter があるなら、それを読んで位置が一致するか見る  ← 決め手
 *   2. なければ、そのクラスのメソッドを何本か読んで、その位置を触っているか見る
 *
 * 確かめられたぶんだけ証拠を足す。だめだったら何も足さない（減点もしない。
 * 「読めなかった」ことは「違う」ことの証拠にはならないため）。
 */
/*
 * 逆アセンブルの回数には上限を置く。目的は 16 個あるので、上限がないと
 * 「開いた瞬間に終わっている」が守れなくなる。使い切ったら検証はやめて、
 * 決着していないことを正直に返す（無理に断定しない）。
 */
function isCancellationError(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.reason === 'per-function-budget-exceeded' || err.message === 'per-function-budget-exceeded') return false;
  return err.name === 'AbortError'
    || err.code === 'ABORT_ERR'
    || err.code === 'pinpoint-analysis-aborted'
    || err.type === 'cancelled'
    || err.reason === 'cancelled';
}

function spent(o) {
  const b = o.budget;
  if (!b) return false;
  return !(b.left > 0);
}
function charge(o, n) {
  if (o.budget && o.budget.left != null) o.budget.left -= (n || 1);
}

async function verifyCandidate(c, goal, o, how, fields = o.fields) {
  const analyze = o.analyze;
  const program = o.program;
  if (!analyze) return;
  const deep = !how || how.deep !== false;
  const offset = BigInt(c.offset);

  const endOf = (addr) => {
    const r = program ? program.functionRange(addr) : null;
    return r ? r.end : null;
  };

  /* 1. アクセサ */
  const analyzedAccessors = new Set();
  for (const [which, m] of [['getter', c.accessors.getter], ['setter', c.accessors.setter]]) {
    if (!m || m.addr == null || spent(o)) continue;
    analyzedAccessors.add(m.addr.toString());
    charge(o);
    const model = await analyze(m.addr, endOf(m.addr));
    if (!model) continue;
    const v = verifyAccessor(model, { offset, size: c.size });
    c.verifications.push({ what: which, sel: m.sel, addr: m.addr, result: v });
    if (which === 'getter' && v.getter) {
      c.verified = true;
      c.evidence.push(evidence('getter-verified', v.exclusive ? 1 : 0.75, {
        sel: m.sel, addr: m.addr, className: c.className,
        offset: c.offset, size: v.size, exclusive: v.exclusive,
      }));
      // 実測した大きさが、表に書いてある大きさと合っているか
      if (v.size && c.size && v.size === c.size &&
          !isPointerFieldType(c.type) && typeFits(goal, c.type) !== 'conflict') {
        const measured = evidence('size-fits', 1, { size: v.size, measured: true });
        const existingIdx = c.evidence.findIndex((e) => e.code === 'size-fits');
        if (existingIdx >= 0) c.evidence[existingIdx] = measured;
        else c.evidence.push(measured);
      }
    }
    if (which === 'setter' && v.setter) {
      c.verified = true;
      c.evidence.push(evidence('setter-verified', v.fromArgument ? 1 : 0.7, {
        sel: m.sel, addr: m.addr, className: c.className,
        offset: c.offset, fromArgument: !!v.fromArgument,
      }));
    }
  }

  /*
   * 2. そのクラス自身のメソッドが、その位置を触っているか。
   *    アクセサがない（直接メンバ変数を使っている）クラスではこちらが決め手になる。
   */
  if (deep && (!c.verified || !c.rmwFound)) {
    const methods = ((c.context.info && c.context.info.info ? c.context.info.info.methods : null) ||
      methodsOfClass(fields, c.className))
      .filter((m) => m && m.addr != null && !analyzedAccessors.has(m.addr.toString()));
    const pick = pickMethodsToRead(methods, goal, 3);
    for (const m of pick) {
      if (m.addr == null || spent(o)) continue;
      charge(o);
      const model = await analyze(m.addr, endOf(m.addr));
      if (!model) continue;
      const use = verifyFunctionHandlesField(model, offset);
      if (!use.touches) continue;
      c.verified = true;
      c.sites.push({
        addr: m.addr, sel: m.sel, className: c.className,
        loads: use.use.loads, stores: use.use.stores,
        rmw: use.use.rmw.slice(0, 2).map(stripHeavyIrRefs), compares: use.use.compares.slice(0, 3),
      });
      c.evidence.push(evidence('access-verified', 1, {
        sel: m.sel, addr: m.addr, className: c.className,
        loads: use.use.loads, stores: use.use.stores,
      }));
      if (use.rmw) {
        c.rmwFound = true;
        c.evidence.push(evidence('rmw-verified', 1, {
          sel: m.sel, addr: m.addr,
          address: use.use.rmw[0] ? use.use.rmw[0].store.address : null,
        }));
      }
      if (use.guard) {
        c.evidence.push(evidence('guard-verified', 0.8, {
          sel: m.sel, addr: m.addr,
          value: use.use.compares[0] ? use.use.compares[0].value : null,
        }));
      }
      if (use.writes) {
        c.evidence.push(evidence('written-in-class', 1, { sel: m.sel, n: use.use.stores }));
      }
    }
  }
}

function methodsOfClass(fields, className) {
  const info = fields ? fields.classInfo(className) : null;
  return info ? (info.methods || []) : [];
}

/**
 * どのメソッドを読むか。全部読むのは重すぎるので、当たりそうなものから。
 *   - 目的の言葉を含むもの（applyDamage: / addCoin:）
 *   - 値を変えそうな動詞（set / add / update / reset / consume / gain）
 *   - それ以外は最初に出てくるもの
 */
export function pickMethodsToRead(methods, goal, n) {
  const scored = [];
  for (const m of methods || []) {
    if (m.addr == null || !m.sel) continue;
    let score = 0;
    if (matchName(goal, m.sel)) score += 3;
    if (/^(set|add|sub|inc|dec|update|apply|consume|gain|use|reset|recover|heal|damage|take|spend|earn)/i.test(m.sel)) score += 2;
    if (/^(?:init(?:$|With|:)|copyWith|encodeWith|(?:dealloc|description|isEqual:?|hash)$)/i.test(m.sel)) score -= 3;
    scored.push({ m, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, n).map((x) => x.m);
}

/* ── 「どこを変えればいいか」 ─────────────────────────────
   決まった値について、コード全体からその位置を触っている命令を集め、
   関数ごとにまとめる。同じクラスのメソッドの中にあるものが本命。 */

function accessGroupKey(offset, size) {
  const offKey = offset.toString();
  const wanted = Number(size) || 0;
  return wanted > 0 ? `${offKey}:${wanted}` : offKey;
}

function readAccessGroup(groups, offset, size) {
  if (!groups) return null;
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

async function collectChangeSites(top, o, fields = o.fields) {
  const req = [{ offset: top.offset, size: top.size || 0 }];
  const res = o.signal ? await o.scanAccess(req, { signal: o.signal }) : await o.scanAccess(req);
  const list = readAccessGroup(res, top.offset, top.size || 0) || [];
  return groupSites(list, o.program, fields, top.className);
}

/**
 * 読み書きしている命令を、関数ごとにまとめる。
 * 同じクラスのメソッドの中にあるものが本命なので、それを先頭に持ってくる。
 */
export function groupSites(list, program, fields, className) {
  const byFunc = new Map();

  for (const s of list || []) {
    const fn = program ? program.functionStartOf(s.addr) : null;
    const key = fn != null ? fn.toString() : 's' + s.addr.toString();
    if (!byFunc.has(key)) {
      const owner = fn != null && fields ? fields.ownerOf(fn) : null;
      byFunc.set(key, {
        addr: fn, owner, first: s.addr, loads: 0, stores: 0,
        sameClass: !!(owner && className && owner.className === className),
        subclass: !!(owner && className && isRelated(fields, owner.className, className)),
      });
    }
    const e = byFunc.get(key);
    if (s.kind === 'load') e.loads++; else e.stores++;
  }

  const out = Array.from(byFunc.values());
  // 同じクラスの中で、書き込んでいるものが最優先。そこが「変える場所」。
  out.sort((a, b) => (b.sameClass - a.sameClass) || (b.subclass - a.subclass) ||
    (b.stores - a.stores) || (b.loads - a.loads));
  return out.slice(0, 40);
}

/** 親子関係にあるクラスか（親の値を子のメソッドが触るのは普通のこと）。 */
function isRelated(fields, a, b) {
  if (!fields || !a || !b) return false;
  let cur = fields.classInfo(a);
  for (let i = 0; i < 8 && cur; i++) {
    if (cur.name === b) return true;
    cur = cur.superName ? fields.classInfo(cur.superName) : null;
  }
  cur = fields.classInfo(b);
  for (let i = 0; i < 8 && cur; i++) {
    if (cur.name === a) return true;
    cur = cur.superName ? fields.classInfo(cur.superName) : null;
  }
  return false;
}

/* ────────────────────────────────────────────────────────────
   クラス表がないバイナリで、名前のない「場所」を特定する
   ────────────────────────────────────────────────────────────

   Swift だけで書かれたアプリ、C++ のゲーム、名前を潰したアプリには
   Objective-C のクラス表がない。名前が 1 つも読めないので、上のやり方は使えない。

   しかし、名前が読めなくても **形** は読める。ゲームの数値はどれも

       読む → 計算する → 同じ場所へ書き戻す

   という形をしていて、しかも「ダメージ %d」のような文言を参照している関数の
   中にある。この 2 つが重なる場所は、そう多くない。だから

       目的の文言を参照している関数を逆アセンブルし、
       その中で読んで計算して書き戻している場所を集め、
       同じ場所を触っている命令がコード全体にいくつあるかを数える

   ところまでやれば、「+0x20 にある 4 バイトの値」までは特定できる。
   名前が付けられない以上「確定」とは呼ばないが、
   「ここを書き換えれば変わります」と言うには十分な材料になる。 */

/**
 * @param {object} opts pinpointField と同じ。加えて
 *   ranked  rank.js の候補（この中の関数を読みにいく）
 */
export async function pinpointLocation(opts) {
  const o = opts || {};
  const goal = o.goal;
  const ranked = o.ranked || [];
  const program = o.program;
  const progress = o.onProgress || (() => {});
  const cancelled = o.isCancelled || (() => false);

  const empty = {
    goal, kind: 'location', verdict: VERDICT.NONE, top: null, runnerUp: null,
    candidates: [], universe: 0, missing: ['no-candidate'], checked: 0, changeSites: [],
  };
  // ふるまいの索引があるなら、目的の文言を参照する関数が 1 つも無くても進める
  const haveShapes = !!(o.shapes && o.shapes.size);
  if (!goal || (!haveShapes && (!ranked.length || !o.analyze))) return empty;

  /* 1. 目的に関係する関数を読んで、触っている場所を集める */
  const byKey = new Map();
  let checked = 0;
  const orderedRanked = ranked.filter((cand) => !(cand.vendor && vendorConflicts(goal.id, cand.vendor)));
  const toAnalyze = o.analyze ? orderedRanked.slice(0, 8) : [];
  for (const cand of toAnalyze) {
    if (cancelled() || spent(o)) break;
    progress({ phase: 'verify-loc', done: checked, all: toAnalyze.length });
    charge(o);
    const range = program ? program.functionRange(cand.addr) : null;
    let model = null;
    try { model = await o.analyze(cand.addr, range ? range.end : null); } catch { model = null; }
    if (!model) continue;
    checked++;

    const owner = o.fields ? o.fields.ownerOf(cand.addr) : null;
    const ownerClass = owner ? owner.className : null;
    const goalStrings = (cand.strings || []).length;
    const rmwTouched = [];
    for (const u of findValueUpdates(model)) {
      const loc = u.location;
      // スタックの一時置き場は「アプリが持っている値」ではないので採らない
      if (loc.stack || loc.key == null) continue;
      const locIdentity = loc.identity != null ? String(loc.identity) : (ownerClass || null);
      const key = (locIdentity != null ? locIdentity + ':' : '') + loc.base + '@' + loc.disp.toString();
      if (!byKey.has(key)) {
        byKey.set(key, {
          key, kind: 'location',
          className: ownerClass, identity: locIdentity,
          base: loc.base, offset: loc.disp, size: loc.size,
          functions: [], updates: [], compares: [],
          goalStringRefs: 0, evidence: [], verifications: [],
          sites: [], siteCount: 0, fusion: null,
        });
      }
      const e = byKey.get(key);
      if (!e.functions.some((f) => f.addr === cand.addr)) {
        e.functions.push({ addr: cand.addr, name: cand.name || null, strings: goalStrings });
        if (goalStrings) e.goalStringRefs++;
      }
      if (u.kind === 'read-modify-write') {
        if (e.updates.length < 4) e.updates.push(stripHeavyIrRefs(u));
        rmwTouched.push(e);
      }
    }
    // どの場所と比べているかまでは命令からは決められないので、
    // 同じ関数の中で RMW が見つかった場所にだけ、しきい値の判定を添える。
    if (rmwTouched.length) {
      const cmps = constantComparisons(model).slice(0, 4);
      for (const e of new Set(rmwTouched)) {
        for (const cmp of cmps) if (e.compares.length < 4) e.compares.push(cmp);
      }
    }
  }
  /*
   * 2'. ふるまいからも候補を出す。
   *
   * 上の 1 は「目的の文言を参照している関数」から降りてくるやり方なので、
   * 文言が 1 つも残っていないアプリでは何も出せない（The Battle Cats には
   * 「attack」も「攻撃」もバイナリ中に無い）。そこで、コード全体の増減の形から
   * 直接候補を立てる。名前も文言も要らない、この 1 本だけが通る道になる。
   */
  if (o.shapes && o.shapes.size) {
    for (const sh of shapesByGoal(o.shapes, goal.id, 8)) {
      const shIdentity = sh.identityKnown && sh.identity != null ? String(sh.identity) : null;
      const key = shIdentity != null ? ('shape@' + shIdentity + '@' + sh.offset) : ('shape@' + sh.offset);
      if (byKey.has(key)) continue;
      byKey.set(key, {
        key, kind: 'location', fromShape: true,
        className: null, identity: shIdentity,
        base: null, offset: BigInt(sh.offset), size: sh.size || 4,
        functions: [], updates: [], compares: [],
        goalStringRefs: 0, evidence: [], verifications: [],
        sites: (sh.sites || []).map((s) => ({ first: s.addr, addr: null, loads: 0, stores: 1 })),
        // 走査で「ここで変わった」と見えた場所。裏取りはこの住所から始める。
        shapeSites: (sh.sites || []).map((s) => s.addr),
        siteCount: sh.usedAsAmount || (sh.decreases + sh.increases),
        fusion: null, shape: sh, proof: [],
      });
    }
  }

  if (!byKey.size) return Object.assign({}, empty, { checked, missing: ['no-value-change'] });

  /* 2. コード全体で、同じ場所を触っている命令がいくつあるかを数える */
  const diagnostics = [];
  let list = Array.from(byKey.values());
  if (o.scanAccess && !cancelled()) {
    try {
      const toScan = list.slice(0, 8);
      const scannedKeys = new Set(toScan.map((e) => accessGroupKey(e.offset, e.size || 0)));
      const req = toScan.map((e) => ({ offset: e.offset, size: e.size || 0 }));
      const groups = o.signal ? await o.scanAccess(req, { signal: o.signal }) : await o.scanAccess(req);
      for (const e of list) {
        const key = accessGroupKey(e.offset, e.size || 0);
        if (!scannedKeys.has(key)) continue;
        const sites = readAccessGroup(groups, e.offset, e.size || 0);
        if (sites == null) continue;
        e.siteCount = sites.length;
        e.sites = groupSites(sites, program, o.fields, null);
      }
    } catch (err) {
      if (isCancellationError(err)) {
        diagnostics.push({ phase: 'scan-access', cancelled: true, message: String(err?.message || err) });
        return {
          kind: 'location',
          verdict: VERDICT.UNKNOWN,
          winner: null,
          candidates: [],
          cancelled: true,
          diagnostics,
        };
      }
      diagnostics.push({
        phase: 'scan-access',
        message: String(err?.message || err),
      });
    }
  }

  /*
   * 2''. 形から立てた候補を、命令まで降りて裏取りする。
   *
   * ここまでの候補は「セクションを 1 回舐めた統計」でしかない。統計は
   * 「+0x30 は 17 か所で減っている」とは言うが、**その 1 か所を開いて見せる**
   * ことはできない。読む人が確かめられないものを答えとは呼べない。
   *
   * そこで上位だけ、その場所を書き換えている関数を実際に逆アセンブルして、
   * 「0x1002f4aa0 の 5 命令がそれだ」というところまで持っていく。
   * 確かめられなかった候補は、確かめられなかったぶん点を下げる。
   */
  if (!cancelled()) await verifyShapes(list, o, progress, cancelled);

  /*
   * 2'''. 同じ場所を指している候補を 1 つにまとめる。
   *
   * 候補は 2 つの入口から立つ（目的の文言を参照する関数の中で見つけた場所と、
   * コード全体のふるまいから立てた場所）。同じ +0x30 が両方から出てくると、
   * 一覧に +0x30 が 2 行並び、しかも **お互いを 2 位として競わせてしまう**。
   * 2 位との差で決着を測っているので、これは「自分自身に負けて絞りきれない」
   * という壊れ方になる。同じ場所は同じ 1 つの主張なので、証拠は足し合わせる。
   *
   * クラス表の無いバイナリでは、場所の身元はずらし幅そのもの
   * （ベースレジスタ名 x8 / x19 は、その関数の中でしか意味を持たない）。
   */
  list = mergeByOffset(list);

  /* 3. 証拠を組む */
  for (const e of list) {
    if (e.updates.length) {
      const last = e.updates[0].steps.length ? e.updates[0].steps[e.updates[0].steps.length - 1] : null;
      e.evidence.push(evidence('loc-rmw', 1, {
        n: e.updates.length,
        address: e.updates[0].store.address,
        op: last ? last.op : null,
      }));
      if (e.updates.some((u) => u.steps && u.steps.length)) {
        e.evidence.push(evidence('loc-arith', 1, { n: e.updates.length }));
      }
    }
    if (e.compares.length) {
      e.evidence.push(evidence('loc-guard', Math.min(1, e.compares.length / 2), {
        value: e.compares[0].value,
      }));
    }
    if (e.goalStringRefs) {
      e.evidence.push(evidence('loc-in-goal-fn', Math.min(1, e.goalStringRefs / 2), {
        n: e.goalStringRefs,
        name: e.functions[0] ? e.functions[0].name : null,
        addr: e.functions[0] ? e.functions[0].addr : null,
      }));
    }
    if (e.functions.length >= 2) {
      e.evidence.push(evidence('loc-shared', Math.min(1, e.functions.length / 3), { n: e.functions.length }));
    }
    if (e.size === 4 || e.size === 8) e.evidence.push(evidence('loc-size', 0.8, { size: e.size }));
    if (e.base) e.evidence.push(evidence('loc-not-stack', 1, { base: e.base }));

    /*
     * コード全体でのふるまい。名前が 1 つも残っていないアプリでは、
     * これが「その値がその目的のものだ」と言える唯一の手がかりになる。
     */
    if (o.shapes) {
      const sh = shapeEvidenceFor(o.shapes, Number(e.offset), goal.id);
      if (sh) {
        e.shape = sh.shape;
        /*
         * そのふるまいが、どれだけ珍しいか。
         *
         * 走査で見えた位置は 342 個あって、そのうち体力の形（減って・増えて・
         * 0 で止まって・減らす量がよそから来る）に当てはまるのは 4 個しかない。
         * ここを固定の ×7 で数えていたので、いくら形が合っていても
         * 「文言を参照している関数の中にあった」に負けていた。
         * 珍しさは測れるのだから、測った値を使う。
         */
        for (const c of sh.codes) {
          let lr = null;
          if (SHAPE_CODES.has(c.code)) {
            const matched = shapeMatchCount(o.shapes, goal.id);
            if (matched <= 0) continue;
            lr = rarityLR(o.shapes.size, matched);
            if (!(lr > 0)) continue;
          }
          e.evidence.push(evidence(c.code, c.strength, c.detail, lr));
        }
      }
    }

    /*
     * 命令まで降りて確かめられたこと。ここだけが「開いて見せられる」証拠になる。
     */
    if (e.fromShape) {
      const proof = e.proof || [];
      const drains = proof.filter((p) => p.change &&
        (p.change.work === 'drain' || p.change.work === 'feed'));
      const changes = proof.filter((p) => p.change);
      if (drains.length) {
        e.evidence.push(evidence('loc-drain-verified', Math.min(1, drains.length / 2), {
          n: drains.length, address: drains[0].change.address,
          fn: drains[0].fn, from: drains[0].change.amount || null,
          offset: e.offset,
        }));
      } else if (changes.length) {
        e.evidence.push(evidence('loc-rmw', Math.min(1, changes.length / 2), {
          n: changes.length, address: changes[0].change.address,
          op: (changes[0].change.ops || [])[0] || null,
        }));
      }
      const clamped = changes.filter((p) => p.change.clamped);
      if (clamped.length) {
        e.evidence.push(evidence('loc-clamp-verified', Math.min(1, clamped.length / 2), {
          n: clamped.length, address: clamped[0].change.address,
        }));
      }
      /*
       * 上限がもう 1 つの値にある（＝「今の値／上限」の組）。
       * 体力・スタミナ・ゲージだけが持つ形で、所持金やスコアは持たない。
       */
      const capped = changes.find((p) => p.change.cappedBy);
      if (capped) {
        e.evidence.push(evidence('loc-capped-by-field', 1, {
          offset: e.offset, cap: capped.change.cappedBy.disp,
          address: capped.change.address, fn: capped.fn,
        }));
      }
      /*
       * どの裏取りでも「1 ずつしか動いていない」なら、それは数える物であって
       * 体力や所持金ではない（残り回数・添字・フレーム数）。
       * これを入れるまで、1 ずつ減って 0 で止まるカウンタが所持金の 1 位だった。
       */
      const moves = changes.filter((p) => p.change.work !== 'set' && p.change.work !== 'read');
      const byOne = moves.filter((p) => p.change.amount &&
        p.change.amount.kind === 'imm' &&
        (p.change.amount.value === 1 || p.change.amount.value === 1n));
      /*
       * 「よそから来た量」を 1 度も見なかったか。
       *
       * 体力なら、どこかに必ず「別のオブジェクトの値ぶん引く」場所がある。
       * 開いて確かめた場所がぜんぶ ±1 で、外から来た量が 1 つも無いなら、
       * それは数える物のほう。全部が ±1 のときだけを見ていると、量の取れなかった
       * 1 件が混ざるだけで、カウンタが体力の 1 位のまま通ってしまう。
       */
      const fromOutside = moves.some((p) => p.change.amount &&
        (p.change.amount.kind === 'field' || p.change.amount.kind === 'call' ||
         p.change.amount.kind === 'arg'));
      if (moves.length >= 2 && byOne.length * 2 >= moves.length && !fromOutside) {
        e.evidence.push(evidence('loc-counter-verified', 1,
          { n: moves.length, byOne: byOne.length }));
      }
      if (e.verifyTried && !changes.length) {
        // 開いてみたが、その場所を書き換えている命令が 1 つも見当たらなかった
        e.evidence.push(evidence('loc-unverified', 1, { tried: e.verifyTried }));
      }
    }
  }

  /*
   * ここでの選択肢は「目的に関係する処理の中で見つかった場所」そのもの。
   * すでに目的で絞ったあとなので、値の総数から始める必要はない。
   * ただし「この中に無い」ぶんの重みは残しておく。
   */
  for (const e of list) e.fusion = fuse(e.evidence, { candidates: list.length, absent: 12 });
  list.sort((a, b) => b.fusion.logOdds - a.fusion.logOdds);

  /*
   * 名前が読めない以上、「確定」とは呼ばない。
   * 位置と形は確かめられても、それが HP であることの裏付けにはならないため。
   */
  const result = decide(list, { maxVerdict: VERDICT.LIKELY });
  for (const e of list) {
    e.probability = e.fusion.probability;
    e.stars = starsOf(e.fusion.probability, e === result.top ? result.verdict : null);
    e.why = explain(e.fusion);
  }

  return {
    goal, kind: 'location',
    verdict: result.verdict,
    top: result.top || null,
    runnerUp: result.runnerUp || null,
    margin: result.margin,
    marginRatio: result.marginRatio,
    missing: result.missing,
    candidates: list.slice(0, resultLimit(o.limit, 10)),
    universe: list.length,
    checked,
    changeSites: result.top ? (result.top.sites || []) : [],
    ...(diagnostics.length ? { diagnostics } : {}),
  };
}

/* ────────────────────────────────────────────────────────────
   処理（関数）を 1 個に決める
   ────────────────────────────────────────────────────────────

   「課金の処理はどこ？」のように、答えが値ではなく処理そのものである目的がある。
   こちらも同じやり方で決める。違うのは決め手で、値のときはアクセサの中身、
   処理のときは「その処理が本当にその値を書き換えているか」になる。 */

/**
 * @param {object} opts pinpointField と同じ。加えて
 *   ranked  rank.js の候補（あれば再利用する）
 *   field   決まった値（あれば、それを触っているかで決め手にする）
 */
function goalShapesFor(o, goal) {
  if (!o || !goal) return [];
  if (Array.isArray(o.shapesByGoal)) return o.shapesByGoal;
  if (o.shapesByGoal instanceof Map) return o.shapesByGoal.get(goal.id) || [];
  if (typeof o.shapesByGoal === 'function') return o.shapesByGoal(o.shapes, goal.id, 8) || [];
  if (o.shapesByGoal && typeof o.shapesByGoal === 'object' && Array.isArray(o.shapesByGoal[goal.id])) {
    return o.shapesByGoal[goal.id];
  }
  if (o.shapes && o.shapes.size) return shapesByGoal(o.shapes, goal.id, 8);
  return [];
}

function collectShapeSeedFunctions(o, goal) {
  const byKey = new Map();
  const list = goalShapesFor(o, goal);
  for (const sh of list.slice(0, 8)) {
    if (!sh) continue;
    const sites = Array.isArray(sh.sites) ? sh.sites : [];
    for (const s of sites) {
      const siteAddr = typeof s === 'object' && s != null ? s.addr : s;
      if (siteAddr == null) continue;
      let addr;
      try { addr = typeof siteAddr === 'bigint' ? siteAddr : BigInt(siteAddr); } catch { continue; }
      const range = o.program?.functionRange?.(addr);
      const start = range?.start ?? o.program?.functionStartOf?.(addr) ?? o.symbols?.functionStartAt?.(addr) ?? addr;
      let fnAddr;
      try { fnAddr = typeof start === 'bigint' ? start : BigInt(start); } catch { continue; }
      const key = fnAddr.toString();
      const existing = byKey.get(key);
      if (existing) {
        existing.sites++;
        if ((sh.score ?? 0) > existing.score) {
          existing.score = sh.score ?? existing.score;
          existing.offset = sh.offset ?? existing.offset;
        }
      } else if (byKey.size < 12) {
        byKey.set(key, { addr: fnAddr, offset: sh.offset ?? null, score: sh.score ?? 0.7, sites: 1 });
      }
    }
  }
  return byKey;
}

export async function pinpointFunction(opts) {
  const o = opts || {};
  const goal = o.goal;
  const ranked = o.ranked || [];
  const progress = o.onProgress || (() => {});
  const cancelled = o.isCancelled || (() => false);

  if (!goal) {
    return { goal, kind: 'function', verdict: VERDICT.NONE, top: null, candidates: [], checked: 0 };
  }
  const shapeSeeds = collectShapeSeedFunctions(o, goal);
  const cxxRtti = o.cxxRtti || o.wasmAnalysis?.cxxRtti || null;
  if (!ranked.length && !shapeSeeds.size && !cxxRtti?.classes?.length) {
    return { goal, kind: 'function', verdict: VERDICT.NONE, top: null, candidates: [], checked: 0 };
  }
  const stringsByFunc = o.stringsByFunc instanceof Map
    ? o.stringsByFunc
    : getCachedStringsByFunction(o.program, o.strings);
  const rttiSeeds = cxxRtti
    ? collectCxxRttiGoalSeeds(goal, {
      cxxRtti,
      wasmAnalysis: o.wasmAnalysis,
      program: o.program,
      matchText,
      vendorOf,
      vendorConflicts,
      stringsByFunc,
      maxSeeds: 24,
      maxPerClass: 3,
    })
    : [];
  if (!ranked.length && !shapeSeeds.size && !rttiSeeds.length) {
    return { goal, kind: 'function', verdict: VERDICT.NONE, top: null, candidates: [], checked: 0 };
  }

  // 事前オッズは「関数の総数」から。1 万個あるなら 1/10000 から始める。
  const universe = Math.max(50, o.functionCount || (o.symbols ? o.symbols.functionCount : 0) || 2000);

  const candidates = [];
  const candByKey = new Map();
  for (const rawCand of ranked.slice(0, 60)) {
    if (!rawCand || rawCand.addr == null) continue;
    const built = buildFunctionCandidate(rawCand, goal, o);
    const existing = candByKey.get(built.key);
    if (existing) {
      if (Array.isArray(rawCand.strings) && rawCand.strings.length) {
        const seenTexts = new Set((existing.strings || []).map((s) => s?.text));
        for (const s of rawCand.strings) {
          if (s && !seenTexts.has(s.text)) {
            existing.strings.push(s);
            seenTexts.add(s.text);
          }
        }
      }
      continue;
    }
    candidates.push(built);
    candByKey.set(built.key, built);
  }

  // Attach shape-site seeds (works even when ranked is empty / zero-string binaries).
  for (const [key, seed] of shapeSeeds.entries()) {
    const strength = Math.max(0.4, Math.min(1, seed.score || 0.7));
    const evItem = evidence('fn-shape-site', strength, {
      offset: seed.offset, goal: goal.id, sites: seed.sites,
    });
    const existing = candByKey.get(key);
    if (existing) {
      if (!existing.evidence.some((e) => e.code === 'fn-shape-site')) existing.evidence.push(evItem);
    } else {
      const name = typeof o.symbols?.nameAt === 'function' ? (o.symbols.nameAt(seed.addr) || null) : null;
      const cand = buildFunctionCandidate({ addr: seed.addr, name, reasons: [], strings: [] }, goal, o);
      cand.evidence.push(evItem);
      candidates.push(cand);
      candByKey.set(key, cand);
    }
  }

  // Attach C++ RTTI class/vtable seeds with monotonic strength scaling so relative
  // IR specificity + structural complexity differentiation survives fuse().
  const normalizeRttiStrength = (raw) => {
    const s = typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : 0.2;
    return Math.max(0.12, Math.min(0.98, s / (s + 0.85)));
  };
  for (const seed of rttiSeeds) {
    const key = seed.addr.toString();
    const evOwner = evidence('fn-owner-class', normalizeRttiStrength(seed.rankScore), {
      className: seed.className,
      slotIndex: seed.slotIndex,
      via: seed.via,
    });
    const existing = candByKey.get(key);
    if (existing) {
      const idx = existing.evidence.findIndex((e) => e.code === 'fn-owner-class' && e.detail?.via === 'cxx-rtti');
      if (idx >= 0) existing.evidence[idx] = evOwner;
      else if (!existing.evidence.some((e) => e.code === 'fn-owner-class' && e.detail?.className === seed.className)) {
        existing.evidence.push(evOwner);
      }
    } else {
      const name = typeof o.symbols?.nameAt === 'function' ? (o.symbols.nameAt(seed.addr) || null) : null;
      const fnStrs = stringsByFunc ? (stringsByFunc.get(seed.addr) || []).map((text) => ({ text })) : [];
      const cand = buildFunctionCandidate({ addr: seed.addr, name, reasons: [], strings: fnStrs }, goal, o);
      const idx = cand.evidence.findIndex((e) => e.code === 'fn-owner-class' && e.detail?.via === 'cxx-rtti');
      if (idx >= 0) cand.evidence[idx] = evOwner;
      else if (!cand.evidence.some((e) => e.code === 'fn-owner-class' && e.detail?.className === seed.className)) {
        cand.evidence.push(evOwner);
      }
      candidates.push(cand);
      candByKey.set(key, cand);
    }
  }

  // Expand stripped core functions in the same linked-library VA neighborhood when
  // matching candidates are thin named wrappers (e.g. ObjC/C API shims).
  // Guard 1: only activate VA-locality fallback when normal search/RTTI yielded sparse candidates.
  if (o.program && o.symbols && candidates.length <= 4) {
    const wrapperAnchors = candidates
      .filter((c) => c.name && c.evidence.some((e) => e.code === 'fn-name-exact' || e.code === 'fn-name-match' || e.code === 'fn-owner-class' || e.code === 'fn-selector'))
      .slice(0, 3);
    if (wrapperAnchors.length > 0) {
      const localCores = expandVaLocalityCoreFunctions(wrapperAnchors, {
        program: o.program,
        symbols: o.symbols,
        excludeKeys: new Set(candByKey.keys()),
        maxOut: 4,
      });
      for (const lc of localCores) {
        const key = lc.addr.toString();
        if (candByKey.has(key)) continue;
        const cand = buildFunctionCandidate({ addr: lc.addr, name: null, reasons: [], strings: [] }, goal, o);
        const strength = Math.max(0.25, Math.min(0.92, lc.score / (lc.score + 40)));
        cand.evidence.push(evidence('fn-va-locality-core', strength, {
          anchor: lc.anchorAddr, anchorName: lc.anchorName, distKb: Math.round(lc.distKb), size: lc.size, callees: lc.callees, via: lc.via,
        }));
        candidates.push(cand);
        candByKey.set(key, cand);
      }
    }
  }

  for (const c of candidates) c.fusion = fuse(c.evidence, { candidates: universe });
  candidates.sort((a, b) => b.fusion.logOdds - a.fusion.logOdds);
  let result = decide(candidates);

  // Multi-hop BFS caller expansion (direct + indirect) up to 4 hops with node & time budgets.
  const expandedCallers = [];
  let callerBfsPartial = false;
  const callerBfsReasons = [];
  if (o.program && (typeof o.program.callersOf === 'function' || typeof o.program.indirectCallersOf === 'function')) {
    const maxHops = Math.max(1, Math.min(4, Number(o.maxCallerHops) || 4));
    const nodeBudget = Math.max(2, Number(o.callerNodeBudget) || 64);
    const timeBudgetMs = Math.max(1, Number(o.callerTimeBudgetMs) || 250);
    const perNodeLimit = 16;
    const bfsStart = Date.now();

    const seedPool = [
      ...candidates.filter((c) => (c.strings || []).length > 0),
      ...candidates.filter((c) => (c.strings || []).length === 0),
    ].slice(0, 6);

    const visited = new Set(seedPool.map((s) => s.key));
    let frontier = seedPool.map((s) => ({
      addr: s.addr,
      key: s.key,
      name: s.name || null,
      hop: 0,
      hasWriteStats: !!(s.stats && (s.stats.store > 0 || s.stats.atomic > 0)),
    }));
    let nodesVisited = 0;

    for (let hop = 1; hop <= maxHops && frontier.length > 0; hop++) {
      if (Date.now() - bfsStart >= timeBudgetMs) {
        callerBfsPartial = true;
        callerBfsReasons.push('caller-time-budget');
        break;
      }
      const nextFrontier = [];
      // Prioritize nodes with write stats first at each hop.
      frontier.sort((a, b) => Number(b.hasWriteStats) - Number(a.hasWriteStats));

      for (const node of frontier) {
        if (cancelled() || spent(o)) {
          callerBfsPartial = true;
          callerBfsReasons.push('caller-cancelled');
          break;
        }
        if (Date.now() - bfsStart >= timeBudgetMs) {
          callerBfsPartial = true;
          callerBfsReasons.push('caller-time-budget');
          break;
        }
        if (nodesVisited >= nodeBudget) {
          callerBfsPartial = true;
          callerBfsReasons.push('caller-node-budget');
          break;
        }

        const direct = typeof o.program.callersOf === 'function'
          ? (o.program.callersOf(node.addr, perNodeLimit) || [])
          : [];
        const indirect = typeof o.program.indirectCallersOf === 'function'
          ? (o.program.indirectCallersOf(node.addr, perNodeLimit, { fields: o.fields, vtables: o.vtables, selRefs: o.selRefs }) || [])
          : [];
        if (direct.complete === false || indirect.complete === false) {
          callerBfsPartial = true;
          if (direct.incompleteReason) callerBfsReasons.push(direct.incompleteReason);
          if (indirect.incompleteReason) callerBfsReasons.push(indirect.incompleteReason);
        }

        const edges = [];
        for (const c of direct) edges.push({ edge: c, edgeKind: (c && c.edgeKind) || 'direct' });
        for (const c of indirect) edges.push({ edge: c, edgeKind: (c && c.edgeKind) || 'address-taken' });
        if (edges.length > 0) {
          const nodeCand = candByKey.get(node.key);
          if (nodeCand) nodeCand.hasExpandedCallers = true;
        }

        // Enrich edges with stats to prioritize store/RMW callers first.
        const enrichedEdges = [];
        for (const { edge, edgeKind } of edges) {
          const rawAddr = typeof edge === 'object' && edge != null ? edge.addr : edge;
          if (rawAddr == null) continue;
          let callerAddr;
          try { callerAddr = typeof rawAddr === 'bigint' ? rawAddr : BigInt(rawAddr); } catch { continue; }
          if (callerAddr === node.addr) continue;
          const callerKey = callerAddr.toString();
          if (visited.has(callerKey)) continue;
          const range = typeof o.program.functionRange === 'function' ? o.program.functionRange(callerAddr) : null;
          const stats = (range && typeof o.program.statsOf === 'function')
            ? o.program.statsOf(range.start, range.end)
            : null;
          const hasWriteStats = !!(stats && (stats.store > 0 || stats.atomic > 0));
          enrichedEdges.push({ edge, edgeKind, callerAddr, callerKey, stats, hasWriteStats });
        }
        enrichedEdges.sort((a, b) => {
          if (a.hasWriteStats !== b.hasWriteStats) return Number(b.hasWriteStats) - Number(a.hasWriteStats);
          return (a.edgeKind === 'direct' ? 0 : 1) - (b.edgeKind === 'direct' ? 0 : 1);
        });

        for (const item of enrichedEdges) {
          if (visited.has(item.callerKey)) continue;
          if (nodesVisited >= nodeBudget) {
            callerBfsPartial = true;
            callerBfsReasons.push('caller-node-budget');
            break;
          }
          visited.add(item.callerKey);
          nodesVisited++;

          const callerName = typeof o.symbols?.nameAt === 'function' ? (o.symbols.nameAt(item.callerAddr) || null) : null;
          let cand = candByKey.get(item.callerKey);
          const evStrength = Math.max(0.30, (item.edgeKind === 'direct' ? 0.52 : 0.44) - (hop - 1) * 0.05);
          const evCode = item.edgeKind === 'direct' ? 'fn-callee-match' : 'fn-callee-match';
          const evItem = evidence(evCode, evStrength, {
            to: node.addr,
            toName: node.name || null,
            site: item.edge?.site ?? null,
            hop,
            edgeKind: item.edgeKind,
            via: `${hop}-hop-${item.edgeKind}`,
          });

          if (!cand) {
            cand = buildFunctionCandidate({
              addr: item.callerAddr,
              name: callerName,
              stats: item.stats,
              reasons: [],
              strings: [],
            }, goal, o);
            cand.hop = hop;
            cand.edgeKind = item.edgeKind;
            cand.hasWriteStats = item.hasWriteStats;
            cand.evidence.push(evItem);
            cand.fusion = fuse(cand.evidence, { candidates: universe });
            candidates.push(cand);
            candByKey.set(item.callerKey, cand);
            expandedCallers.push(cand);
          } else {
            if (cand.hop == null) cand.hop = hop;
            if (!cand.edgeKind) cand.edgeKind = item.edgeKind;
            if (item.hasWriteStats) cand.hasWriteStats = true;
            if (!cand.evidence.some((e) => e.code === evCode && e.detail?.to === node.addr)) {
              cand.evidence.push(evItem);
              cand.fusion = fuse(cand.evidence, { candidates: universe });
            }
          }

          nextFrontier.push({
            addr: item.callerAddr,
            key: item.callerKey,
            name: callerName,
            hop,
            hasWriteStats: item.hasWriteStats,
          });
        }
        if (callerBfsPartial) break;
      }
      frontier = nextFrontier;
      if (callerBfsPartial) break;
    }

    if (expandedCallers.length) {
      expandedCallers.sort((a, b) => Number(!!b.hasWriteStats) - Number(!!a.hasWriteStats));
      candidates.sort((a, b) => b.fusion.logOdds - a.fusion.logOdds);
      result = decide(candidates);
    }
  }

  let checked = 0;
  const diagnostics = [];
  if (o.analyze) {
    const seen = new Set();
    let aborted = false;
    for (let round = 0; round < MAX_ROUNDS; round++) {
      if (aborted || result.verdict === VERDICT.CONFIRMED) break;
      if (cancelled() || spent(o)) break;
      const targets = candidates.filter((c) => !seen.has(c.key)).slice(0, VERIFY_ROUND);
      if (!targets.length) break;
      const dirty = [];
      for (const c of targets) {
        if (cancelled() || spent(o)) break;
        seen.add(c.key);
        progress({ phase: 'verify-fn', done: checked, all: checked + targets.length });
        charge(o);
        const beforeLen = c.evidence.length;
        try { await verifyFunctionCandidate(c, goal, o); } catch (err) {
          if (isCancellationError(err)) {
            aborted = true;
            diagnostics.push({ phase: 'verify-fn', key: c.key, cancelled: true, message: String(err?.message || err) });
            break;
          }
          diagnostics.push({ phase: 'verify-fn', key: c.key, message: String(err?.message || err) });
        }
        if (c.evidence.length !== beforeLen) dirty.push(c);
        checked++;
      }
      if (dirty.length) {
        for (const c of dirty) c.fusion = fuse(c.evidence, { candidates: universe });
        candidates.sort((a, b) => b.fusion.logOdds - a.fusion.logOdds);
        result = decide(candidates);
      }
    }
    if (!aborted && expandedCallers.length && result.verdict !== VERDICT.CONFIRMED && !cancelled() && !spent(o)) {
      const pendingCallers = expandedCallers.filter((c) => !seen.has(c.key));
      const dirty = [];
      for (const c of pendingCallers) {
        if (cancelled() || spent(o)) break;
        seen.add(c.key);
        progress({ phase: 'verify-fn', done: checked, all: checked + pendingCallers.length });
        charge(o);
        const beforeLen = c.evidence.length;
        try { await verifyFunctionCandidate(c, goal, o); } catch (err) {
          if (isCancellationError(err)) {
            aborted = true;
            diagnostics.push({ phase: 'verify-fn-caller', key: c.key, cancelled: true, message: String(err?.message || err) });
            break;
          }
          diagnostics.push({ phase: 'verify-fn-caller', key: c.key, message: String(err?.message || err) });
        }
        if (c.evidence.length !== beforeLen) dirty.push(c);
        checked++;
      }
      if (dirty.length) {
        for (const c of dirty) c.fusion = fuse(c.evidence, { candidates: universe });
        candidates.sort((a, b) => b.fusion.logOdds - a.fusion.logOdds);
        result = decide(candidates);
      }
    }
  }

  // Structural relay demotion & write-function promotion (strictly structural, no name lists).
  let structuralDirty = false;
  for (const c of candidates) {
    const hasVerifiedWrite = c.evidence.some((e) =>
      e.code === 'fn-writes-field' || e.code === 'fn-field-rmw-clamped' ||
      e.code === 'fn-field-rmw' || e.code === 'fn-store-observed'
    );
    const hasFormula = c.evidence.some((e) => e.code === 'fn-formula-verified');
    const hasExactName = c.evidence.some((e) => e.code === 'fn-name-exact' || e.code === 'fn-selector');
    const hasWriteStats = !!(c.hasWriteStats || (c.stats && c.stats.covered !== false && (c.stats.store > 0 || c.stats.atomic > 0)));
    const analyzedNoWrite = c.instructions > 0 && !hasVerifiedWrite;
    const statsNoWrite = !!(c.stats && c.stats.covered !== false && c.stats.total > 0 && c.stats.store === 0 && (c.stats.atomic || 0) === 0);
    const hasStringRef = (c.strings || []).length > 0 || c.evidence.some((e) => e.code === 'fn-string-ref' || e.code === 'fn-string-exclusive');

    if (hasStringRef && !hasVerifiedWrite && !hasFormula && !hasExactName &&
        (analyzedNoWrite || (statsNoWrite && (c.hasExpandedCallers || goal.expects?.store)))) {
      c.isStringRelay = true;
      if (!c.evidence.some((e) => e.code === 'fn-string-relay')) {
        c.evidence.push(evidence('fn-string-relay', 1, { reason: 'string-only-no-store', hop: c.hop ?? 0 }, 0.08));
        structuralDirty = true;
      }
    }

    if ((c.hop ?? 0) >= 1 && (hasVerifiedWrite || hasWriteStats)) {
      if (!c.evidence.some((e) => e.code === 'fn-caller-write-target')) {
        const lrBoost = hasVerifiedWrite ? 5.0 : 2.6;
        c.evidence.push(evidence('fn-caller-write-target', 1, {
          hop: c.hop,
          edgeKind: c.edgeKind || 'direct',
          verified: hasVerifiedWrite,
        }, lrBoost));
        structuralDirty = true;
      }
    }
  }
  if (structuralDirty) {
    for (const c of candidates) c.fusion = fuse(c.evidence, { candidates: universe });
    candidates.sort((a, b) => b.fusion.logOdds - a.fusion.logOdds);
    result = decide(candidates);
  }

  const dedupedCandidates = dedupeFunctionCandidates(candidates);
  for (const c of dedupedCandidates) {
    c.score = Math.round(c.fusion.logOdds * 100) / 100;
    c.probability = c.fusion.probability;
    c.stars = starsOf(c.fusion.probability, c === result.top ? result.verdict : null);
    c.why = explain(c.fusion);
    c.pinpointReasons = extractCandidateReasons(c);
  }
  const finalCandidates = dedupedCandidates.slice(0, resultLimit(o.limit, 12));
  if (o.evidenceStore) {
    recordPinpointEvidence(o.evidenceStore, {
      goal,
      query: goal?.text || '',
      epoch: o.epoch ?? 0,
      candidates: finalCandidates,
      pinpointResult: { candidates: finalCandidates },
    });
  }

  /*
   * 「絞りきれていません」には 2 通りある。
   *   決め手が無くて並んでいる  … まだ何も分かっていない
   *   どれも命令で確かめられた  … その処理が本当に複数ある
   *
   * 攻撃力の計算が sub_100036588（アップ・コンボ）と sub_10003950C（ダウン・無効）に
   * 分かれているのは、絞り込みの失敗ではなく、そういう作りだという答え。
   * 数えておいて、画面で言い分けられるようにする。
   */
  const tiedVerified = dedupedCandidates.filter(
    (c) => c.fusion && c.fusion.verified > 0 && c.fusion.probability >= CONFIRM_P).length;
  const uniqueBfsReasons = [...new Set(callerBfsReasons.filter(Boolean))];

  return {
    goal, kind: 'function',
    verdict: result.verdict,
    top: result.top || null,
    runnerUp: result.runnerUp || null,
    margin: result.margin,
    marginRatio: result.marginRatio,
    missing: result.missing,
    tiedVerified,
    candidates: finalCandidates,
    partial: callerBfsPartial,
    ...(uniqueBfsReasons.length ? { partialReason: uniqueBfsReasons[0], completeness: { complete: !callerBfsPartial, partial: callerBfsPartial, reasons: uniqueBfsReasons } } : { completeness: { complete: true, partial: false, reasons: [] } }),
    universe, checked,
    ...(diagnostics.length ? { diagnostics } : {}),
  };
}

/* ────────────────────────────────────────────────────────────
   形から立てた候補を、逆アセンブルで裏取りする
   ──────────────────────────────────────────────────────────── */

/* 裏取りに開く関数の数と、開く候補の数。ここを増やすと確実に遅くなる。 */
const VERIFY_CANDIDATES = 4;
const VERIFY_FUNCTIONS = 3;

/**
 * 候補の中の「形から出たもの」について、その位置を書き換えている関数を実際に開き、
 * 何をしているのかを命令から取り出して e.proof に積む。
 */
async function verifyShapes(list, o, progress, cancelled) {
  if (!o.analyze) return;
  const targets = list.filter((e) => e.fromShape && (e.shapeSites || []).length)
    .slice(0, VERIFY_CANDIDATES);
  if (!targets.length) return;
  const program = o.program || null;
  let done = 0;
  for (const e of targets) {
    e.proof = [];
    e.verifyTried = 0;
    const seen = new Set();
    for (const site of e.shapeSites) {
      if (cancelled() || spent(o)) return;
      if (e.proof.length >= VERIFY_FUNCTIONS) break;
      const range = program ? program.functionRange(site) : null;
      const start = range ? range.start : null;
      if (start == null || seen.has(start.toString())) continue;
      seen.add(start.toString());
      progress({ phase: 'verify-shape', done: done++, all: targets.length * VERIFY_FUNCTIONS });
      charge(o);
      e.verifyTried++;
      let model = null;
      try { model = await o.analyze(start, range.end != null ? range.end : null); }
      catch { model = null; }
      if (!model) continue;
      const purpose = describePurpose({
        model, addr: start, fields: o.fields, textAt: o.textAt || null,
      });
      if (!purpose) continue;
      const change = changeAt(purpose, e.offset);
      /*
       * その場所を触っていなければ、証拠にはしない。
       * 走査の側の取り違え（分岐をまたいだ追跡）はここで落ちる。
       */
      if (!change) continue;
      e.proof.push({ fn: start, change, purpose, site });
      if (!e.functions.some((f) => f.addr === start)) {
        e.functions.push({ addr: start, name: null, strings: 0 });
      }
    }
    /*
     * 大きさは、実際に読み書きしている命令に合わせる。
     *
     * 見出しに「8 バイト」と出しながら、そのすぐ下の裏取りが
     * 「4 バイトを減らす」と言っている、という食い違いがここで消える。
     * 走査や別の候補が見た大きさより、開いて数えたほうが確か。
     */
    const tally = new Map();
    for (const p of e.proof) {
      const s = p.change.size;
      if (s) tally.set(s, (tally.get(s) || 0) + 1);
    }
    let best = null;
    for (const [s, n] of tally) if (!best || n > best[1]) best = [s, n];
    if (best) { e.size = best[0]; e.sizeVerified = true; }
  }
}

/**
 * 同じずらし幅を指している候補を 1 つにたたむ。
 *
 * 残すのは「材料の多いほう」。目的の文言を参照する関数から出たものは
 * 読んだ命令と比較を持っているので、そちらを台にして、ふるまい側の
 * 裏取り（proof / shape / 走査で数えた場所）を足し込む。
 */
function locationIdentityOf(e) {
  if (!e) return null;
  if (e.className) return String(e.className);
  if (e.identity != null) return String(e.identity);
  if (e.shape && e.shape.identityKnown && e.shape.identity != null) return String(e.shape.identity);
  return null;
}

function mergeByOffset(list) {
  const byOffset = new Map();
  const out = [];
  for (const e of list) {
    const key = e.offset != null ? e.offset.toString() : e.key;
    const buckets = byOffset.get(key);
    const eId = locationIdentityOf(e);
    let hit = null;
    if (buckets) {
      if (eId != null) {
        hit = buckets.find((b) => locationIdentityOf(b) === eId) ||
          buckets.find((b) => locationIdentityOf(b) == null) ||
          null;
      } else if (buckets.length === 1) {
        hit = buckets[0];
      } else {
        hit = buckets.find((b) => locationIdentityOf(b) == null) || null;
      }
    }
    if (!hit) {
      if (buckets) buckets.push(e);
      else byOffset.set(key, [e]);
      out.push(e);
      continue;
    }
    if (!hit.className && e.className) hit.className = e.className;
    if (hit.identity == null && e.identity != null) hit.identity = e.identity;
    // 大きさは、実際に開いて数えたほうを優先する（見出しと裏取りを食い違わせない）
    if (e.sizeVerified && !hit.sizeVerified) { hit.size = e.size; hit.sizeVerified = true; }
    else if (!hit.size && e.size) hit.size = e.size;
    if (!hit.base && e.base) hit.base = e.base;
    if (e.fromShape) {
      hit.fromShape = true;
      hit.shape = hit.shape || e.shape;
      hit.shapeSites = (hit.shapeSites || []).concat(e.shapeSites || []);
      hit.proof = (hit.proof || []).concat(e.proof || []);
      if (e.verifyTried) hit.verifyTried = (hit.verifyTried || 0) + e.verifyTried;
    } else {
      hit.updates = hit.updates.concat(e.updates);
      hit.compares = hit.compares.concat(e.compares);
    }
    for (const f of e.functions) {
      const existing = hit.functions.find((x) => x.addr === f.addr);
      if (!existing) hit.functions.push(f);
      else if ((f.strings || 0) > (existing.strings || 0)) existing.strings = f.strings;
    }
    hit.goalStringRefs = hit.functions.filter((f) => (f.strings || 0) > 0).length;
    if ((e.siteCount || 0) > (hit.siteCount || 0)) {
      hit.siteCount = e.siteCount;
      if (e.sites && e.sites.length) hit.sites = e.sites;
    }
  }
  return out;
}

/* 「命令で確かめたうえで、ほぼ確実」と言える確率。 */
const CONFIRM_P = 0.99;

/* ふるまいが「その目的の値である」と名指ししている証拠。珍しさから尤度比を作る。 */
const SHAPE_CODES = new Set(['loc-damage-source', 'loc-resource-drain', 'loc-self-resource']);

/* その目的のふるまいに当てはまる位置が、走査で見えた中に何個あるか。 */
const shapeMatchCache = new WeakMap();
function shapeMatchCount(shapes, goalId) {
  let per = shapeMatchCache.get(shapes);
  if (!per) { per = new Map(); shapeMatchCache.set(shapes, per); }
  if (!per.has(goalId)) per.set(goalId, shapesByGoal(shapes, goalId, 64).length);
  return per.get(goalId);
}

/* rank.js の理由コード → 尤度比つきの証拠へ翻訳する。
   点数のままだと、候補の数を考えに入れられないため。 */
const REASON_TO_EVIDENCE = {
  'string-ref': 'fn-string-ref',
  'name-match': 'fn-name-match',
  'callee-name': 'fn-callee-match',
  'caller-name': 'fn-caller-match',
  'calls-match': 'fn-callee-match',
  'called-by-match': 'fn-caller-match',
  numeric: 'fn-numeric',
  popular: 'fn-called-often',
  'size-penalty': 'fn-too-large',
  vendor: 'third-party-class',
  'crypto-const': 'fn-crypto-const',
};

function buildFunctionCandidate(c, goal, o) {
  const ev = [];
  const owner = o.fields ? o.fields.ownerOf(c.addr) : null;

  for (const r of c.reasons || []) {
    let code = Object.hasOwn(REASON_TO_EVIDENCE, r.code) ? REASON_TO_EVIDENCE[r.code] : null;
    if (!code) continue;
    if (r.code === 'vendor') {
      code = c.vendor && c.vendor.confidence && c.vendor.confidence !== 'high'
        ? 'library-prefix-class'
        : 'third-party-class';
      ev.push(evidence(code, 1, r.detail));
      continue;
    }
    if (code === 'fn-numeric' && ev.some((e) => e.code === 'fn-numeric')) continue;
    // 元の配点を 0..1 の濃さに直す（配点の最大で割る）
    const strength = Math.max(0.2, Math.min(1, Math.abs(r.points) / 25));
    ev.push(evidence(code, strength, r.detail));
  }

  /*
   * 開発者が書いた文言による名指し。
   *
   * 「攻撃力アップ:%d 基ダ×(100+%d+[コンボ:%d])÷100」を参照している関数が、
   * 17MB の中にこの 1 個しかない ——「攻撃力の計算はここ」と言い切れる材料は、
   * クラス名が残っていないアプリではこれしかない。上の rank 由来の証拠は
   * 「文字列を参照している」までしか見ておらず、何個の関数が参照しているかを
   * 捨てていたので、ここで排他性から尤度比を作り直す。
   *
   * 別々の文言はそれぞれ独立した観測として数える（同じ文言の重複は数えない）。
   */
  const fnRole = c.name ? numericSymbolRole(goal, c.name) : 'neutral';
  const hasVendorConflict = !!(c.vendor && vendorConflicts(goal.id, c.vendor));
  const total = Math.max(50, o.functionCount || (o.symbols ? o.symbols.functionCount : 0) || 2000);
  if (total > 0 && fnRole !== 'non-value' && !hasVendorConflict) {
    const seenText = new Set();
    const named = [];
    for (const s of c.strings || []) {
      if (!s || s.users == null || s.users <= 0 || seenText.has(s.text)) continue;
      seenText.add(s.text);
      const lr = exclusiveLR(total, s.users, s.score || 0, s.text);
      if (lr <= 1) continue;
      named.push({ s, lr });
    }
    // 効きの強い（＝いちばん排他的な）ものから、決められた本数だけ数える
    named.sort((a, b) => b.lr - a.lr);
    for (const { s, lr } of named.slice(0, EXCLUSIVE_MAX_STRINGS)) {
      ev.push(evidence('fn-string-exclusive', 1,
        { text: s.text, addr: s.addr, site: s.site, users: s.users, of: total }, lr));
    }
  }
  if (owner) {
    const m = matchName(goal, owner.sel || '');
    if (m) ev.push(evidence('fn-selector', m.score, { sel: owner.sel, className: owner.className }));
    const cm = matchText(goal, owner.className);
    if (cm) ev.push(evidence('fn-owner-class', cm.score, { className: owner.className }));
  }
  if (c.name) {
    const leaf = extractCallableLeaf(c.name).leaf;
    if (matchName(goal, c.name) || (leaf && matchName(goal, leaf))) {
      const norm = normalizeFieldName(leaf || c.name.replace(/^[-+]\[[^\s]+\s|\]$/g, ''));
      const m = matchField(goal, norm);
      if ((m && m.exact) || numericSymbolRole(goal, c.name) === 'value') {
        ev.push(evidence('fn-name-exact', 1, { name: c.name }));
      }
    }
  }

  return {
    key: c.addr.toString(),
    kind: 'function',
    addr: c.addr,
    name: c.name || null,
    owner,
    stats: c.stats || null,
    strings: c.strings || [],
    evidence: ev,
    verifications: [],
    updates: [],
    fusion: null,
  };
}

/*
 * 文言に書かれている計算式の数字が、命令の即値として実在するか。
 *
 * 「攻撃力アップ:%d 基ダ×(100+%d+[コンボ:%d])÷100」の 100 が、
 * その文言を参照している関数の中に即値として 12 個ある——これは偶然ではない。
 * 開発者の書いた説明と、コンパイラが吐いた命令が、別々の出どころで一致している。
 *
 * 小さい数（0〜9）は何にでも出るので数えない。
 */
const FORMULA_MIN_CONST = 10;

const FORMULA_ASSET_EXT_RE = /(?:^|[\s"'(\[])(?:[\w.%/-]+\/)?[\w.%-]+\.(?:png|jpe?g|webp|gif|svg|bmp|tga|dds|pvr|astc|ktx|mp3|wav|ogg|m4a|aac|mp4|mov|json|xml|plist|yaml|yml|ini|cfg|csv|tsv|txt|bin|dat|db|sqlite|sql|lua|js|ts|py|rb|sh|cpp|cxx|cc|c|h|hpp|hh|mm|m|swift|kt|java|cs|rs|go|dll|so|dylib|a|o|obj|exe|apk|ipa|zip|gz|tar|pak|bundle|asset|prefab|unity|fbx|ttf|otf|woff2?|fnt|shader|glsl|metal|hlsl|vert|frag|html?|css)(?:$|\b|[\s"')\]:])/i;
const FORMULA_RTTI_RE = /(?:^|\b)_?Z(?:N\d+[A-Za-z_]|K\d+|St|T[A-Z])/;
const FORMULA_LOG_TAG_RE = /^\s*(?:\[[^\]]{1,40}\]\s*|<[A-Za-z0-9_.:-]{1,32}>\s*|(?:ERROR|WARN(?:ING)?|INFO|DEBUG|TRACE|FATAL|LOG|ASSERT(?:ION)?)\s*[:\[])/i;
const FORMULA_SOURCE_LINE_RE = /\.(?:c|cc|cpp|cxx|h|hpp|m|mm|swift|java|kt|cs|rs|go):\d+/i;
const FORMULA_CXX_SIG_RE = /(?:\b[A-Za-z_]\w*::[A-Za-z_~]\w*\s*\(|\b(?:const\s+)?(?:void|bool|int|float|double|char|size_t|u?int\d+_t|auto|std::\w+)\s+[A-Za-z_]\w*::|::[A-Za-z_]\w*<[^>]*>)/;
const FORMULA_SYNTAX_RE = /(?:[+×÷*=<≥≤>]|(?:\d|\)|%[diuoxXfFeEgG])\s*[-\/]\s*(?:\d|\(|%[A-Za-z])|%[-+0 #]*(?:\d+|\*)?(?:\.(?:\d+|\*))?(?:hh|h|ll|l|z|t|j|L)?[diuoxXfFeEgG]|\d+\s*%|\b(?:min|max|clamp|floor|ceil|round|mod)\s*\()/i;
const FORMULA_INSN_RE = /^(?:add|adds|sub|subs|cmp|cmn|ccmp|ccmn|fcmp|fadd|fsub|fmul|fdiv|mov|movz|movn|movk|movzx|movsx|movsxd|fmov|tst|test|imul|mul|idiv|div|inc|dec|lea|addss|subss|mulss|divss|addsd|subsd|mulsd|divsd|comiss|comisd|ucomiss|ucomisd)$/i;
const NUMERIC_MUL_DIV_RE = /^(mul|imul|madd|msub|sdiv|udiv|idiv|div|fmul|fdiv|mulss|divss|mulsd|divsd)$/i;
const NUMERIC_ADD_SUB_RE = /^(add|adds|sub|subs|inc|dec|fadd|fsub|addss|subss|addsd|subsd)$/i;
const CTRL_BOUNDARY_RE = /^(?:b(?:\.|$)|cbz$|cbnz$|tbz$|tbnz$|br$|blr$|bl$|ret$|retq$|retaa$|retab$|jmp$|jmpq$|j[a-z]{1,4}$|call$|callq$)/i;

function isFormulaString(text) {
  if (typeof text !== 'string') return false;
  const s = text.trim();
  if (!s) return false;
  if (FORMULA_RTTI_RE.test(s)) return false;
  if (FORMULA_LOG_TAG_RE.test(s)) return false;
  if (FORMULA_SOURCE_LINE_RE.test(s)) return false;
  if (FORMULA_ASSET_EXT_RE.test(s)) return false;
  if (FORMULA_CXX_SIG_RE.test(s)) return false;
  return FORMULA_SYNTAX_RE.test(s);
}

function regIdentity(op) {
  if (!op) return null;
  if (typeof op === 'string') {
    const s = op.trim().toLowerCase();
    if (s === 'wzr' || s === 'xzr') return 'zr';
    if (s === 'sp' || s === 'wsp') return 'sp';
    if (s === 'fp' || s === 'x29' || s === 'w29') return 'fp';
    const m = /^[wx](\d+)$/.exec(s);
    if (m) return 'x' + m[1];
    if (s === 'rsp' || s === 'esp') return 'sp';
    if (s === 'rbp' || s === 'ebp') return 'fp';
    const x86 = /^(?:[re]?([abcd])x|([abcd])[hl]|[re]?(si|di)l?|r(8|9|1[0-5])[dwb]?|xmm(\d+))$/.exec(s);
    if (x86) {
      if (x86[1] || x86[2]) return 'r' + (x86[1] || x86[2]) + 'x';
      if (x86[3]) return 'r' + x86[3];
      if (x86[4]) return 'r' + x86[4];
      if (x86[5]) return 'xmm' + x86[5];
    }
    return null;
  }
  if (op.k === 'reg') {
    const name = String(op.text || op.name || '').trim().toLowerCase();
    if (op.cls === 'zr' || name === 'wzr' || name === 'xzr') return 'zr';
    if (op.cls === 'sp' || name === 'sp' || name === 'wsp') return 'sp';
    if ((op.cls === 'gp' && op.num === 29) || name === 'fp' || name === 'x29' || name === 'w29') return 'fp';
    if (op.cls === 'gp' && op.num != null) return 'x' + op.num;
    if (name) return regIdentity(name);
  }
  return null;
}

function isImmOperand(op) {
  if (!op) return false;
  if (typeof op === 'string') {
    const s = op.trim();
    return s.startsWith('#') || /pageoff/i.test(s) || /^-?(?:0x[0-9a-f]+|\d+)$/i.test(s);
  }
  return op.k === 'imm';
}

function operandListOf(insn) {
  if (Array.isArray(insn?.ops) && insn.ops.length) return insn.ops;
  if (typeof insn?.operands === 'string' && insn.operands.trim()) {
    return insn.operands.split(',').map((s) => s.trim());
  }
  return [];
}

function countPureNumericArithmetic(insns) {
  let count = 0;
  const adrpRegs = new Set();
  let prevWasAdrp = false;
  let prevAdrpReg = null;

  for (const insn of insns || []) {
    const mn = String(insn?.mnemonic || '').trim();
    if (!mn) {
      prevWasAdrp = false;
      prevAdrpReg = null;
      continue;
    }
    const ops = operandListOf(insn);
    const dstKey = regIdentity(ops[0]);

    if (/^adrp$/i.test(mn)) {
      if (dstKey && dstKey !== 'zr') adrpRegs.add(dstKey);
      prevWasAdrp = true;
      prevAdrpReg = dstKey;
      continue;
    }

    if (NUMERIC_MUL_DIV_RE.test(mn)) {
      count++;
      if (dstKey && dstKey !== 'zr') adrpRegs.delete(dstKey);
      prevWasAdrp = false;
      prevAdrpReg = null;
      continue;
    }

    if (NUMERIC_ADD_SUB_RE.test(mn)) {
      if (/^f(?:add|sub)$/i.test(mn)) {
        count++;
      } else {
        const src1Key = regIdentity(ops[1]);
        const src2Key = regIdentity(ops[2]);
        const isZeroDst = dstKey === 'zr';
        const isStackOrFp = dstKey === 'sp' || dstKey === 'fp' ||
          src1Key === 'sp' || src1Key === 'fp' ||
          src2Key === 'sp' || src2Key === 'fp';
        const isAdrpPageAdd = /^add$/i.test(mn) &&
          isImmOperand(ops[2]) &&
          ((src1Key && adrpRegs.has(src1Key)) || (prevWasAdrp && (!prevAdrpReg || prevAdrpReg === src1Key)));
        if (!isZeroDst && !isStackOrFp && !isAdrpPageAdd) {
          count++;
        }
      }
      if (dstKey && dstKey !== 'zr') adrpRegs.delete(dstKey);
      prevWasAdrp = false;
      prevAdrpReg = null;
      continue;
    }

    if (CTRL_BOUNDARY_RE.test(mn)) {
      adrpRegs.clear();
    } else {
      if (Array.isArray(insn?.writes)) {
        for (const w of insn.writes) {
          const wk = regIdentity(w);
          if (wk) adrpRegs.delete(wk);
        }
      }
      if (!insn?.memory || insn.memory.kind !== 'store') {
        if (dstKey && dstKey !== 'zr') adrpRegs.delete(dstKey);
      }
    }
    prevWasAdrp = false;
    prevAdrpReg = null;
  }
  return count;
}

const RMW_STACK_REGS = new Set(['sp', 'fp', 'x29', 'w29', 'rsp', 'rbp', 'esp', 'ebp', 'rip', 'eip']);
const RMW_LOAD_RE = /^(?:ldr|ldur|ldrsw|ldrh|ldrb|ldursw|mov|movsx|movsxd|movzx|movss|movsd)$/i;
const RMW_STORE_RE = /^(?:str|stur|strh|strb|mov|movss|movsd)$/i;
const RMW_DIRECT_MEM_OP_RE = /^(?:add|sub|adc|sbb|inc|dec)$/i;
const RMW_SUB_RE = /^(?:sub|subs|fsub|subss|subsd|dec|sbb)$/i;
const RMW_ADD_RE = /^(?:add|adds|fadd|addss|addsd|inc|adc)$/i;
const RMW_CLAMP_RE = /^(?:cmp|cmn|fcmp|csel|csinc|csinv|csneg|fmax|fmin|fmaxnm|fminnm|cmov\w+|b\.(?:le|lt|ge|gt|ls|lo|hi|hs|eq|ne)|cbz|cbnz|tbz|tbnz|j(?:le|l|ge|g|be|b|ae|a|s|ns|e|ne))$/i;
const RMW_CALL_RE = /^(?:bl|blr|blraa|blrab|call|callq)$/i;

function parseFieldMemRef(insn) {
  if (insn?.memory && !insn.memory.stack && insn.memory.base) {
    const base = String(insn.memory.base).toLowerCase();
    if (RMW_STACK_REGS.has(base)) return null;
    const rawOff = insn.memory.disp ?? insn.memory.offset;
    const off = rawOff != null ? String(rawOff) : '0';
    return { base, offset: off, kind: insn.memory.kind || null };
  }
  const ops = String(insn?.operands || insn?.ops || '');
  const mArm = /\[([xw]\d+|sp|fp)(?:,\s*#(-?0x[0-9a-f]+|-?\d+))?\]/i.exec(ops);
  if (mArm) {
    const base = mArm[1].toLowerCase();
    if (RMW_STACK_REGS.has(base)) return null;
    return { base, offset: (mArm[2] || '0').toLowerCase(), kind: null };
  }
  const mX86 = /\[([re]?(?:ax|bx|cx|dx|si|di|bp|sp)|r(?:[89]|1[0-5])d?)(?:\s*([+-])\s*(0x[0-9a-f]+|\d+))?\]/i.exec(ops);
  if (mX86) {
    const base = mX86[1].toLowerCase();
    if (RMW_STACK_REGS.has(base)) return null;
    const sign = mX86[2] === '-' ? '-' : '';
    const off = mX86[3] ? `${sign}${mX86[3].toLowerCase()}` : '0';
    return { base, offset: off, kind: null };
  }
  return null;
}

/**
 * General-purpose Read-Modify-Write (+ clamp/bounds-check) field detector for
 * ARM64 and x86-64 instruction streams. Excludes stack/frame slots.
 */
export function detectFieldRmwPatterns(insns) {
  const list = Array.isArray(insns) ? insns : [];
  const loads = new Map();
  const fields = [];
  let subRmwCount = 0;
  let addRmwCount = 0;
  let clampedRmwCount = 0;

  for (let i = 0; i < list.length; i++) {
    const insn = list[i];
    const mn = String(insn?.mnemonic || insn?.mn || '').trim().toLowerCase();
    if (!mn) continue;
    if (RMW_CALL_RE.test(mn)) { loads.clear(); continue; }
    const opsText = String(insn?.operands || insn?.ops || '').trim();
    const firstComma = opsText.indexOf(',');
    const dstOp = (firstComma >= 0 ? opsText.slice(0, firstComma) : opsText).trim();
    const mem = parseFieldMemRef(insn);
    const dstIsMem = dstOp.includes('[');

    if (mem && RMW_DIRECT_MEM_OP_RE.test(mn) && dstIsMem) {
      const hasSub = RMW_SUB_RE.test(mn);
      const hasAdd = RMW_ADD_RE.test(mn);
      let clamped = false;
      for (let k = i + 1; k < Math.min(list.length, i + 5); k++) {
        const km = String(list[k]?.mnemonic || list[k]?.mn || '').trim().toLowerCase();
        if (RMW_CLAMP_RE.test(km)) { clamped = true; break; }
      }
      if (hasSub) subRmwCount++; else if (hasAdd) addRmwCount++;
      if (clamped) clampedRmwCount++;
      fields.push({
        base: mem.base, offset: mem.offset, kind: hasSub ? 'sub' : 'add', clamped,
        loadAddr: insn.address ?? insn.addr ?? null,
        storeAddr: insn.address ?? insn.addr ?? null,
      });
      continue;
    }

    if (mem) {
      const key = `${mem.base}:${mem.offset}`;
      const isStore = mem.kind === 'store'
        || (RMW_STORE_RE.test(mn) && (mn.startsWith('st') || dstIsMem));
      const isLoad = !isStore && (mem.kind === 'load' || RMW_LOAD_RE.test(mn));
      if (isLoad) {
        loads.set(key, { idx: i, addr: insn.address ?? insn.addr ?? null });
        continue;
      }
      if (isStore) {
        const prev = loads.get(key);
        if (prev && i - prev.idx <= 16) {
          let hasSub = false, hasAdd = false, clamped = false;
          for (let k = prev.idx + 1; k < i; k++) {
            const km = String(list[k]?.mnemonic || list[k]?.mn || '').trim().toLowerCase();
            if (RMW_SUB_RE.test(km)) hasSub = true;
            if (RMW_ADD_RE.test(km)) hasAdd = true;
            if (RMW_CLAMP_RE.test(km)) clamped = true;
          }
          if (hasSub || hasAdd) {
            if (!clamped) {
              for (let k = i + 1; k < Math.min(list.length, i + 4); k++) {
                const km = String(list[k]?.mnemonic || list[k]?.mn || '').trim().toLowerCase();
                if (RMW_CLAMP_RE.test(km)) { clamped = true; break; }
              }
            }
            if (hasSub) subRmwCount++; else addRmwCount++;
            if (clamped) clampedRmwCount++;
            fields.push({
              base: mem.base, offset: mem.offset, kind: hasSub ? 'sub' : 'add', clamped,
              loadAddr: prev.addr,
              storeAddr: insn.address ?? insn.addr ?? null,
            });
            loads.delete(key);
          }
        }
        continue;
      }
    }

    if (!dstIsMem && dstOp) {
      const dstBase = dstOp.toLowerCase();
      for (const key of loads.keys()) {
        if (key.startsWith(`${dstBase}:`)) loads.delete(key);
      }
    }
  }
  return { rmwCount: fields.length, subRmwCount, addRmwCount, clampedRmwCount, fields };
}

function verifyFormula(c, insns, goal) {
  if (!goal?.expects?.numeric) return null;
  const wanted = new Map();          // 定数 → それを書いている文言
  for (const s of c.strings || []) {
    if (!s || !s.text || s.users == null || s.users > 2) continue;
    if (!isFormulaString(s.text)) continue;
    for (const m of String(s.text).matchAll(/(?<![A-Za-z0-9_.])(\d+)(?![A-Za-z0-9_]|\.\d)/g)) {
      const v = Number(m[1]);
      if (!(v >= FORMULA_MIN_CONST) || !Number.isSafeInteger(v)) continue;
      if (!wanted.has(v)) wanted.set(v, s.text);
    }
  }
  if (!wanted.size) return null;

  const seen = new Map();
  const adrpRegs = new Set();
  for (const i of insns || []) {
    const mn = String(i?.mnemonic || '').trim();
    const ops = operandListOf(i);
    const dstKey = regIdentity(ops[0]);
    if (/^adrp$/i.test(mn)) {
      if (dstKey && dstKey !== 'zr') adrpRegs.add(dstKey);
      continue;
    }
    if (i?.memory || !FORMULA_INSN_RE.test(mn)) {
      if (CTRL_BOUNDARY_RE.test(mn)) adrpRegs.clear();
      else if (dstKey && dstKey !== 'zr' && (!i?.memory || i.memory.kind !== 'store')) adrpRegs.delete(dstKey);
      continue;
    }
    if (/^(?:add|adds|sub|subs)$/i.test(mn)) {
      const src1Key = regIdentity(ops[1]);
      if (dstKey === 'sp' || dstKey === 'fp' || src1Key === 'sp' || src1Key === 'fp') {
        if (dstKey && dstKey !== 'zr') adrpRegs.delete(dstKey);
        continue;
      }
      if (/^add$/i.test(mn) && src1Key && adrpRegs.has(src1Key)) {
        if (dstKey && dstKey !== 'zr') adrpRegs.delete(dstKey);
        continue;
      }
    }
    if (/^movn$/i.test(mn)) {
      if (dstKey && dstKey !== 'zr') adrpRegs.delete(dstKey);
      continue;
    }
    const rawOps = Array.isArray(i.ops) ? i.ops : [];
    const maxImmIdx = /^(?:movk|movz|ccmp|ccmn)$/i.test(mn)
      ? 1
      : (/^(?:add|adds|sub|subs)$/i.test(mn) ? 2 : rawOps.length - 1);
    for (let idx = 0; idx < rawOps.length; idx++) {
      if (idx > maxImmIdx) break;
      const op = rawOps[idx];
      if (!op || op.k !== 'imm' || op.shift || op.kind === 'shift') continue;
      const v = Number(op.value);
      if (!wanted.has(v)) continue;
      seen.set(v, (seen.get(v) || 0) + 1);
    }
    if (dstKey && dstKey !== 'zr') adrpRegs.delete(dstKey);
  }
  if (!seen.size) return null;

  const hits = [...seen.entries()].sort((a, b) => b[1] - a[1]);
  const [value, count] = hits[0];
  return {
    // 何度も出てくるほど、たまたま同じ数字だった見込みは薄い
    strength: Math.min(1, 0.5 + 0.1 * count),
    detail: { value, count, text: wanted.get(value), constants: hits.length },
  };
}

/**
 * その関数が、目的の値を本当に書き換えているかを命令で確かめる。
 * 「名前がそれっぽい」から「その値をここで減らしている」へ上げる工程。
 */
async function verifyFunctionCandidate(c, goal, o) {
  const program = o.program;
  const range = program ? program.functionRange(c.addr) : null;
  const model = await o.analyze(c.addr, range ? range.end : null);
  if (!model) return;
  c.instructions = (model.instructions || []).length;

  const field = o.field || null;
  const ownerMismatch = !!(
    field && c.owner && c.owner.className && field.className &&
    c.owner.className !== field.className &&
    !isRelated(o.fields, c.owner.className, field.className)
  );
  if (field && field.source !== 'cxx' && !ownerMismatch) {
    const use = verifyFunctionHandlesField(model, BigInt(field.offset));
    if (use.touches) {
      c.evidence.push(evidence(use.writes ? 'fn-writes-field' : 'fn-touches-field', 1, {
        className: field.className, name: field.plain || field.name,
        loads: use.use.loads, stores: use.use.stores,
      }));
      c.updates = use.use.rmw.slice(0, 3).map(stripHeavyIrRefs);
      c.verified = true;
    }
  }

  /* 目的が期待している命令の形が、本当にあるか（統計ではなく実物で） */
  const expects = goal.expects || {};
  const insns = model.instructions || [];
  if (!field && expects.store) {
    let set = new Set(['x0', 'rdi', 'rcx']);
    try { const sr = selfRegisters(model); if (sr?.set) set = sr.set; } catch { /* lightweight model */ }
    const stores = insns.filter((i) => i.memory && i.memory.kind === 'store' &&
      !i.memory.stack && set.has(i.memory.base));
    if (stores.length) {
      c.evidence.push(evidence('fn-store-observed', 0.55, { n: stores.length, self: true }));
    }
  }
  if (!field && expects.numeric && !c.evidence.some((e) => e.code === 'fn-numeric')) {
    const numCount = countPureNumericArithmetic(insns);
    if (numCount) c.evidence.push(evidence('fn-numeric', Math.min(1, numCount / 3), { n: numCount }));
  }
  if (expects.store) {
    const rmw = detectFieldRmwPatterns(insns);
    if (rmw.clampedRmwCount > 0) {
      c.evidence.push(evidence('fn-field-rmw-clamped', Math.min(1, 0.7 + 0.15 * rmw.clampedRmwCount), {
        count: rmw.clampedRmwCount, fields: rmw.fields.slice(0, 6),
      }));
      c.verifications.push({ what: 'field-rmw', clamped: true, fields: rmw.fields.slice(0, 6) });
    } else if (rmw.rmwCount > 0) {
      c.evidence.push(evidence('fn-field-rmw', Math.min(1, 0.55 + 0.15 * rmw.rmwCount), {
        count: rmw.rmwCount, fields: rmw.fields.slice(0, 6),
      }));
      c.verifications.push({ what: 'field-rmw', clamped: false, fields: rmw.fields.slice(0, 6) });
    }
  }

  // Optional WASM per-function structural analysis when raw ARM64 bytes are available.
  try {
    const fnRawBytes = (() => {
      if (model.rawBytes instanceof Uint8Array && model.rawBytes.length >= 4) return model.rawBytes;
      if (o.codeBytes instanceof Uint8Array && range && o.region?.vmAddr != null) {
        const base = BigInt(o.region.vmAddr);
        const startOff = Number(BigInt(c.addr) - base);
        const endOff = range.end != null ? Number(BigInt(range.end) - base) : startOff;
        if (startOff >= 0 && endOff > startOff && endOff <= o.codeBytes.length) {
          return o.codeBytes.subarray(startOff, endOff);
        }
      }
      return null;
    })();
    if (fnRawBytes && fnRawBytes.length >= 4) {
      const fnArch = o.architecture || o.arch || model.architecture || model.arch || program?.architecture || program?.arch || 'arm64';
      if (expects.store) {
        const wasmRmw = scanArm64RmwFields(fnRawBytes, { arch: fnArch });
        if (!wasmRmw.unsupportedArch && wasmRmw.hits.length) {
          const hasClamped = c.evidence.some((e) => e.code === 'fn-field-rmw-clamped');
          const hasAnyRmw = hasClamped || c.evidence.some((e) => e.code === 'fn-field-rmw');
          const wasmClamped = wasmRmw.hits.filter((h) => h.clamped);
          if (wasmClamped.length && !hasClamped) {
            const prevIdx = c.evidence.findIndex((e) => e.code === 'fn-field-rmw');
            const clampedEv = evidence('fn-field-rmw-clamped', Math.min(1, 0.7 + 0.15 * wasmClamped.length), {
              count: wasmClamped.length,
              fields: wasmClamped.slice(0, 6).map((h) => ({
                base: 'x' + h.baseReg, offset: h.disp, kind: h.opKind === 1 ? 'sub' : 'add', clamped: true,
              })),
            });
            if (prevIdx >= 0) c.evidence[prevIdx] = clampedEv;
            else c.evidence.push(clampedEv);
            c.verifications.push({ what: 'field-rmw', clamped: true, engine: wasmRmw.engine, count: wasmClamped.length });
          } else if (!hasAnyRmw) {
            c.evidence.push(evidence('fn-field-rmw', Math.min(1, 0.55 + 0.15 * wasmRmw.hits.length), {
              count: wasmRmw.hits.length,
              fields: wasmRmw.hits.slice(0, 6).map((h) => ({
                base: 'x' + h.baseReg, offset: h.disp, kind: h.opKind === 1 ? 'sub' : 'add', clamped: false,
              })),
            }));
            c.verifications.push({ what: 'field-rmw', clamped: false, engine: wasmRmw.engine, count: wasmRmw.hits.length });
          }
        }
      }
      const beh = classifyArm64Behavior(fnRawBytes, { arch: fnArch });
      if (beh.valid) c.wasmBehavior = beh;
      const abi = inferArm64Abi(fnRawBytes, { arch: fnArch });
      if (abi.valid) c.wasmAbi = abi;
      const fp = fingerprintArm64Func(fnRawBytes, { arch: fnArch });
      if (fp.valid) c.wasmFingerprint = fp;
    }
  } catch { /* non-fatal: keep disassembly-based verification intact */ }

  if (expects.crypto || goal?.id === 'crypto') {
    const cd = analyzeCryptoInsnDensity(insns);
    if (cd.hwCryptoCount > 0) {
      c.evidence.push(evidence('fn-crypto-hw-insn', Math.min(1, 0.75 + 0.1 * cd.hwCryptoCount), {
        hwCryptoCount: cd.hwCryptoCount, bitwiseCount: cd.bitwiseCount,
      }));
      c.verifications.push({ what: 'crypto-insn', hwCryptoCount: cd.hwCryptoCount, bitwiseCount: cd.bitwiseCount });
    } else if (cd.highBitwiseDensity || cd.hasXorLoop) {
      c.evidence.push(evidence('fn-crypto-bitwise', Math.min(1, 0.55 + Math.max(cd.bitwiseRatio, cd.hasXorLoop ? 0.25 : 0)), {
        bitwiseCount: cd.bitwiseCount, bitwiseRatio: Math.round(cd.bitwiseRatio * 100) / 100,
        xorCount: cd.xorCount, rotateCount: cd.rotateCount, hasXorLoop: cd.hasXorLoop,
      }));
      c.verifications.push({ what: 'crypto-bitwise', bitwiseCount: cd.bitwiseCount, xorCount: cd.xorCount, rotateCount: cd.rotateCount, hasXorLoop: cd.hasXorLoop });
    }
  }

  /*
   * 文言が書いている計算式を、命令の即値で確かめる。
   * クラス表が無いアプリでは、これが唯一の「逆アセンブルで確かめた」になる。
   */
  const formula = verifyFormula(c, insns, goal);
  if (formula) {
    c.evidence.push(evidence('fn-formula-verified', formula.strength, formula.detail));
    c.verifications.push(Object.assign({ what: 'formula' }, formula.detail));
    c.verified = true;
  }

  c.verifications.push({ what: 'instructions', instructions: c.instructions });
}

/**
 * 値と処理をまとめて決める。UI はこれ 1 本を呼べばよい。
 *
 * 値が決まったら、その値を書き換えている処理も同じ確度で決めにいく。
 * 「HP はここ、変えるならこの処理のこの命令」までを 1 回で出すのが狙い。
 */
export async function pinpoint(opts) {
  const o = opts || {};
  const cancelled = () => Boolean(o.signal?.aborted || o.isCancelled?.());
  let field = await pinpointField(o);

  /*
   * クラス表がなくて名前から特定できなかったときは、形から場所を特定しにいく。
   * ここで諦めると、Swift だけのアプリや名前を潰したアプリで何も言えなくなる。
   */
  if (!cancelled() && !field.top && ((o.ranked && o.ranked.length) || (o.shapes && o.shapes.size))) {
    const loc = await pinpointLocation(o);
    if (loc.top) field = loc;
  }

  let fn = null;
  if (!cancelled() && ((o.ranked && o.ranked.length) || (o.shapes && o.shapes.size) || o.shapesByGoal || Boolean(o.cxxRtti?.classes?.length || o.wasmAnalysis?.cxxRtti?.classes?.length))) {
    fn = await pinpointFunction(Object.assign({}, o, {
      // Offset-only function verification cannot establish a C++ owner.
      field: field.top && field.top.source !== 'cxx' ? {
        offset: field.top.offset, className: field.top.className,
        plain: field.top.plain, name: field.top?.field?.name ?? null,
      } : null,
    }));
  }

  return {
    goal: o.goal,
    field,
    function: fn,
    // 何をもって「決まった」と言えるかは、値と処理で別々に持つ
    verdict: bestVerdict(field, fn),
  };
}

function bestVerdict(field, fn) {
  const a = field ? field.verdict : VERDICT.NONE;
  const b = fn ? fn.verdict : VERDICT.NONE;
  return verdictRank(a) >= verdictRank(b) ? a : b;
}

export { VERDICT };
