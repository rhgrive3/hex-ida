/*
 * goalc.js — Goal Compiler。「知りたいこと」を、engine が探せる問い合わせに翻訳する。
 *
 * これまでの GOALS は 16 個のプリセットだった。初心者の入口としては良いが、
 *
 *     「戦闘終了時にXPが増える場所」
 *
 * のような普通の質問には答えられない。プリセットを 100 個に増やしても
 * 101 個目で同じことが起きる。だからプリセットを増やすのではなく、
 * 文を分解して問い合わせに変える。
 *
 *     ENTITY            XP / experience
 *     EVENT             battle end
 *     ACTION            increase
 *     EXPECTED DATAFLOW oldValue → arithmetic → store
 *     CONTEXT           battle result / reward / clear
 *     SINK              persistent player state
 *
 * ここは翻訳だけを担う。探索も点数付けもしない（rank.js / pinpoint.js の仕事）。
 *
 * きまり:
 *   1. 分からない問いは「分からない」と言う。当てずっぽうの ENTITY を作らない。
 *   2. 何が足りないかを missing に必ず書く。利用者が言い直せるように。
 *   3. ここで出す語は「手がかり」であって「正解」ではない。証明は命令が行う。
 */

import { goalById, goalFromPreset, parseGoal, expandTerms, SINGLE_CHAR_CJK_CONCEPTS, isIdentifierLikeQuery } from './goals.js';
import { affirmativeRestorePhrase, asksToRestore, PERSISTENCE_INPUT_TERMS, restoreQueryTerm } from './analysis/persistence-intent.js';
import { pick } from './i18n.js';

/* ── 動き（ACTION） ─────────────────────────────────────────
 *
 * 順番に意味がある。「決める」を「調べる」より先に見ないと、
 * 「ガチャでレア度を決めてる」が単なる検索になってしまう。
 */
const ACTIONS = [
  { id: 'increase', ja: '増える', en: 'increases',
    re: /増え|増や|加算|足し|足す|加える|上がる|貰|もら|獲得|入手|付与|\badd(s|ed|ing)?\b|increas|\bgain/i },
  { id: 'decrease', ja: '減る', en: 'decreases',
    re: /減ら|減る|減っ|引く|消費|失う|下がる|喰らう|くらう|被ダメ|\bsub(tract)?\b|decreas|reduce|\bspend|consume|\blose\b/i },
  { id: 'decide', ja: '決める', en: 'decides',
    re: /決め|決ま|決定|抽選|選ば|選ぶ|振り分け|決めて|抽出|lottery|\bdecid|determin|\bpick\b|\broll\b|choose/i },
  { id: 'detect', ja: '見つける・検知する', en: 'detects',
    re: /検知|検出|不正|改造|チート|見破|バレ|ban\b|detect|cheat|tamper|jailbreak|integrity/i },
  { id: 'send', ja: '送る', en: 'sends',
    re: /送信|送る|送っ|アップロード|通信し|post\b|upload|\bsend/i },
  { id: 'save', ja: '保存する', en: 'saves',
    re: /保存|セーブ|書き込|永続|persist|\bsave\b|\bwrite\b/i },
  { id: 'check', ja: '調べる', en: 'checks',
    re: /判定|チェック|確認|検証|比べ|しきい値|閾値|\bcheck|verif|validat|compare/i },
  { id: 'set', ja: '設定する', en: 'sets',
    re: /設定|セット|書き換え|変更|上書き|\bset\b|assign|overwrite/i },
  { id: 'read', ja: '読み出す', en: 'reads',
    re: /読み|取得|取り出|参照し|\bget\b|\bread\b|fetch|load\b/i },
];

// A button describes one operation regardless of the language of its label.
const CALCULATE_ACTION = { id: 'calculate', ja: '計算する', en: 'calculates' };
const RESTORE_ACTION = { id:'restore', ja:'復元する', en:'restores' };
const UPDATE_ACTION = { id: 'update', ja: '増減する', en: 'changes' };
const FIXED_OPERATIONS = new Map([
  ['hp', 'set'], ['attack', 'calculate'], ['damage', 'calculate'],
  ['item', 'update'], ['battle-money', 'update'], ['cooldown', 'check'], ['speed', 'set'],
]);

/* ── できごと（EVENT） ──────────────────────────────────────── */

const EVENTS = [
  { id: 'battle-end', ja: '戦闘の終わり', en: 'battle end',
    re: /戦闘(終了|後|の終わり)|バトル(終了|後)|クリア(時|後)|リザルト|勝利|敗北|決着|battle[\s_-]*(end|result|finish)|\bvictory\b|\bresult\b/i,
    terms: ['battle', 'result', 'clear', 'finish', 'victory', '戦闘', 'クリア', 'リザルト'] },
  { id: 'launch', ja: 'アプリの起動', en: 'app launch',
    re: /起動(時|直後)?|立ち上げ|launch|didFinishLaunching|\bstartup\b/i,
    terms: ['launch', 'startup', 'didFinishLaunching', '起動'] },
  { id: 'purchase-done', ja: '購入の完了', en: 'purchase completed',
    re: /購入(後|完了|時)|課金(後|完了)|決済(後|完了)|transaction[\s_-]*(complete|finish)|purchased/i,
    terms: ['purchase', 'transaction', 'receipt', 'restore', '購入'] },
  { id: 'login', ja: 'ログイン', en: 'login',
    re: /ログイン(時|後)|サインイン|\blogin\b|sign[\s_-]*in/i,
    terms: ['login', 'signin', 'auth', 'session', 'ログイン'] },
  { id: 'level-up', ja: 'レベルアップ', en: 'level up',
    re: /レベルアップ|レベルが上が|level[\s_-]*up/i,
    terms: ['levelup', 'level', 'rankup', 'レベルアップ'] },
  { id: 'damage-taken', ja: 'ダメージを受けたとき', en: 'on damage',
    re: /攻撃(を)?受け|被弾|ダメージ(を)?受け|やられ|take[\s_-]*damage|onHit/i,
    terms: ['damage', 'hit', 'hurt', 'applyDamage', '被弾'] },
  { id: 'tick', ja: '毎フレーム', en: 'every frame',
    re: /毎(フレーム|秒)|定期的|フレームごと|update(時)?|\btick\b/i,
    terms: ['update', 'tick', 'frame', 'step'] },
];

/* ── 実体（ENTITY）を補う語彙 ────────────────────────────────
 *
 * goals.js の SYNONYMS は「経験値」は拾うが「XP」は拾わない（exp とは綴りが違う）。
 * 目的語だけをここで補う。プリセットの語彙は goals.js のものを使う。
 */
const ENTITY_EXTRA = [
  { re: /\bxp\b|経験値|\bexp\b|experience/i, terms: ['exp', 'experience', 'xp', '経験値'], goal: 'level' },
  { re: /レア(度|リティ)|rarity|\brare\b/i, terms: ['rarity', 'rare', 'grade', 'tier', 'レア'], goal: 'gacha' },
  { re: /所持数|個数|在庫|stock|count\b/i, terms: ['count', 'num', 'amount', 'stock'], goal: 'item' },
  { re: /クールダウン|再使用|cool[\s_-]*down|\bcd\b|recast/i, terms: ['cooldown', 'recast', 'cd', 'interval'], goal: 'cooldown' },
  { re: /チケット|ticket/i, terms: ['ticket', 'pass', 'チケット'], goal: null },
  { re: /ハート|heart/i, terms: ['heart', 'life', 'ハート'], goal: 'stamina' },
];

/* 「プレイヤーの経験値」の「プレイヤー」は持ち主であって、探す値ではない。
 * REG-QUALIFIER-OWNER (tests/state-key-rank.test.mjs): 目的語（EXP）と同じ重みに
 * すると、player や user を含むだけの無関係な名前で上位が埋まっていた。目的語が
 * 分かっているときに限り、持ち主の語は弱い手がかりとして残す。 */
const OWNER_TERMS = new Set(['player', 'user', 'hero', 'プレイヤー', 'enemy', 'monster', 'mob', '敵']);
const OWNER_WEIGHT = 0.4;

/* ── 時間そのものを扱う問い ─────────────────────────────────
 *
 * 「時間停止」「即終了」は、どちらも残り時間という状態への操作を指す。
 * 名前が消えたアプリでも「時間を減らして 0 と比べる」形は残るので、
 * その形を探してよい問いかどうかだけをここで決める。
 * 単なる「アプリ終了」や、別の対象が分かっている問いには使わない。
 */
const TIME_WORDS = String.raw`時間|タイマー|カウントダウン|\b(?:time|timer|countdown)(?:\b|(?=[\s_-]*(?:limit|left|up|over|out)\b))`;
const TIME_STATE_RE = new RegExp(TIME_WORDS, 'i');
/* REG-EARLY-END-PHRASE (tests/state-key-rank.test.mjs): 「即終了」は正解が 1 位だが、
 * 「即座に終了する関数」や「すぐ終わる処理」は候補なしだった。副詞と動詞の言い換え、
 * 間に入る場面（「すぐにバトルを終わらせる」）、英語の逆順（end the game instantly）を
 * 同じ問いとして読む。何を終えるかが別の対象なら（アプリ、セッション）、その語が
 * 残るので時間の問いにはならない。 */
const SCENE = String.raw`(?:ゲーム|プレイ|バトル|戦闘|ステージ|試合|ラウンド|クエスト|ミッション)`;
const SCENE_EN = String.raw`(?:the\s+|a\s+|this\s+)?(?:game|play|battle|stage|match|round|level|quest|mission)`;
const EARLY_END_RE = new RegExp(
  String.raw`(?:(?:即座|即時|即刻|即|瞬時|瞬間的|強制的|強制|直ち)(?:に|で)?|(?:今)?すぐ(?:さま|に)?|一瞬で|一発で|いきなり)\s*` +
  String.raw`(?:${SCENE}\s*[をがにで]?\s*)?` +
  String.raw`(?:終了|終わ(?:ら(?:せ[るたて]?)?|[るりっ][たて]?)?|終え[るたて]?|クリア|勝利|勝[つちっ][たて]?|決着)(?:さ?せ[るたて]?)?` +
  String.raw`|\b(?:instant(?:ly)?|immediate(?:ly)?|force|forcibly|quickly)[\s_-]*(?:finish|end|win|clear|over|complet)(?:s|es|ed|e|ing)?\b` +
  String.raw`|\b(?:finish|end|win|clear|complet)(?:s|es|ed|e|ing)?\s+(?:${SCENE_EN}\s+)?(?:instantly|immediately|right\s+away|at\s+once)\b`, 'i');
/* REG-TIME-SUBJECT (tests/state-key-rank.test.mjs): `injection time` や
 * `dispatch timer` は時刻や別の部品の名前を尋ねている。時間の語があるだけで
 * 残り時間とみなすと、共有タイマーの関数が無関係な問いの 1 位に割り込んだ。
 * 時間への操作と場面を表す語を除いて、何も残らない問いだけを対象にする。 */
const TIME_CONTEXT_RE = new RegExp(TIME_WORDS + String.raw`|残り|制限|停止|止め[るて]?|止ま[るっ]て?|延長|延ば[すし]|増や[すし]|増加|減ら[すし]|減[るり]|減少|無限|固定|切れ` +
  String.raw`|${SCENE}|する|処理|関数|場所|箇所|部分|ところ|どこ|コード|命令|[のをがはにで]` +
  // "function that ends the game instantly": the first words only ask for code.
  String.raw`|^(?:find\s+)?(?:the\s+|a\s+)?(?:function|code|routine|place)\s+(?:that|which|where|to|for)\b` +
  String.raw`|\b(?:remaining|limit|left|up|over|out|stop|freeze|pause|extend|add|infinite|unlimited|game|play|battle|stage|match|round|the|of|is|in|a|to)\b|[\s_\-・、。?？!！]+`, 'gi');
/* REG-TIME-ELAPSED (tests/state-key-rank.test.mjs): 「処理時間」「プレイ時間」は
 * かかった時間で、0 へ減っていく残り時間ではない。ただし「プレイ時間制限」や
 * `play time left` のように、残り・上限・停止を尋ねていれば残り時間である。 */
const ELAPSED_RE = /処理時間|プレイ時間|\bplay[\s_-]*time\b/i;
const RUNS_OUT_RE = /残り|制限|切れ|止[めま]|停止|延長|無限|固定|\b(?:left|limit|remaining|up|over|out|stop|freeze|pause|extend|infinite|unlimited)\b/i;
const EARLY_END_TERMS = ['finish', 'timeUp', 'timeOver', 'gameOver'];

/* ── 期待するデータフローの形 ───────────────────────────────── */

const SHAPES = {
  /* 読んで、計算して、同じところへ書き戻す。増減はほぼ必ずこの形。 */
  RMW: 'read-modify-write',
  /* 既存値を読まず、値をそのまま書き込む。 */
  WRITE: 'write',
  /* 何かを作って返す（乱数から等級を決める、など）。 */
  PRODUCE: 'produce',
  /* しきい値と比べて分かれる。 */
  COMPARE: 'compare',
  /* どこかへ渡す（通信・保存）。 */
  TRANSFER: 'transfer',
  /* 形を決めつけない。 */
  ANY: 'any',
};

const RANDOM_CALLS = ['arc4random', 'arc4random_uniform', 'rand', 'random', 'srand',
  'mt19937', 'SecRandomCopyBytes', 'drand48'];
const NETWORK_CALLS = ['NSURLSession', 'CFNetwork', 'send', 'connect', 'curl_easy_perform'];
const SAVE_CALLS = ['NSUserDefaults', 'fopen', 'fwrite', 'NSKeyedArchiver', 'sqlite3_step', 'write'];

/* 動きごとに、命令の形として何を期待するか。 */
function expectationOf(action, entityGoal) {
  const base = { calls: [], control: [], memory: [], constants: [] };
  switch (action) {
    case 'increase':
    case 'decrease':
    case 'update':
      return Object.assign(base, {
        memory: ['load', 'store'],
        control: ['compare'],           // 上限・下限で丸めていることが多い
        shape: SHAPES.RMW,
        steps: ['read', 'arithmetic', 'store'],
      });
    case 'set':
      return Object.assign(base, { memory: ['store'], shape: SHAPES.WRITE, steps: ['value', 'store'] });
    case 'calculate':
      return Object.assign(base, { shape: SHAPES.PRODUCE, steps: ['read', 'arithmetic', 'result'] });
    case 'decide':
      return Object.assign(base, {
        calls: RANDOM_CALLS.slice(),
        control: ['branch', 'compare'],
        memory: ['store'],
        shape: SHAPES.PRODUCE,
        steps: ['random', 'compare', 'branch', 'result'],
      });
    case 'detect':
    case 'check':
      return Object.assign(base, {
        control: ['branch', 'compare'],
        shape: SHAPES.COMPARE,
        steps: ['read', 'compare', 'branch'],
      });
    case 'send':
      return Object.assign(base, { calls: NETWORK_CALLS.slice(), shape: SHAPES.TRANSFER, steps: ['collect', 'call'] });
    case 'save':
      return Object.assign(base, { calls: SAVE_CALLS.slice(), memory: ['load'], shape: SHAPES.TRANSFER, steps: ['read', 'call'] });
    case 'restore':
      return Object.assign(base, { shape: SHAPES.TRANSFER, steps: ['read', 'decode', 'apply'] });
    case 'read':
      return Object.assign(base, { memory: ['load'], shape: SHAPES.ANY, steps: ['read'] });
    default:
      return Object.assign(base, {
        shape: entityGoal ? SHAPES.RMW : SHAPES.ANY,
        steps: [],
      });
  }
}

/* 動きと実体から、値の行き先を決める。 */
function sinkOf(action, entityGoal) {
  if (action === 'send') return 'network';
  if (action === 'save') return 'persistent-state';
  if (action === 'restore') return 'restored-state';
  if (action === 'decide' || action === 'calculate') return 'produced-value';
  if (action === 'detect' || action === 'check') return 'branch-decision';
  if (action === 'read') return 'display';
  if (action === 'increase' || action === 'decrease' || action === 'update' || action === 'set') {
    return entityGoal === 'network' ? 'network' : 'persistent-state';
  }
  return 'unknown';
}

/* ── 本体 ───────────────────────────────────────────────────── */

/**
 * 自由入力を AnalysisQuery に翻訳する。
 *
 * @param {string} text
 * @param {{presetId?: string}} options Explicit goal for a fixed purpose button.
 * @returns {object} AnalysisQuery
 */
export function compileGoal(text, { presetId } = {}) {
  const preset = presetId == null ? null : goalFromPreset(presetId);
  if (presetId != null && !preset) throw new RangeError('goal-preset-unknown');
  const raw = String(text || preset?.text || '').trim();

  const originalGoal = preset || parseGoal(raw);
  const literal = originalGoal?.literalLabel;
  const restoresState = !preset && !literal && asksToRestore(raw);
  const searchPhrase = restoresState ? affirmativeRestorePhrase(raw) : raw;
  const parsedGoal = restoresState ? parseGoal(searchPhrase) : originalGoal;
  const fixedOperation = FIXED_OPERATIONS.get(presetId);
  const action = fixedOperation === 'calculate' ? CALCULATE_ACTION
    : fixedOperation === 'update' ? UPDATE_ACTION
    : restoresState ? RESTORE_ACTION
    : literal ? null : ACTIONS.find((a) => fixedOperation ? a.id === fixedOperation : a.re.test(raw)) || null;
  const event = fixedOperation || literal ? null : EVENTS.find((e) => e.re.test(searchPhrase)) || null;

  /* ── 実体 ── */
  const entityTerms = [];
  const pushTerm = (t) => {
    const s = String(t || '').trim();
    if (!s) return;
    if (!entityTerms.some((x) => x.toLowerCase() === s.toLowerCase())) entityTerms.push(s);
  };

  let entityGoal = parsedGoal && !parsedGoal.free
    ? goalById(parsedGoal.id)
    : null;
  for (const extra of ENTITY_EXTRA) {
    if (preset || literal || parsedGoal?.scopedTerms || !extra.re.test(searchPhrase)) continue;
    for (const t of extra.terms) pushTerm(t);
    if (!entityGoal && extra.goal) entityGoal = goalById(extra.goal);
  }
  // A fixed button supplies its entity by ID, not by matching translated copy.
  const expanded = preset || literal || parsedGoal?.scopedTerms ? [] : expandTerms(searchPhrase);
  if (literal) pushTerm(literal);
  for (const term of parsedGoal?.searchTerms || []) pushTerm(term);
  for (const t of expanded) {
    if (t.weight >= 1) pushTerm(t.word);
  }
  if (entityGoal) {
    for (const t of (goalTerms(entityGoal.id) || [])) pushTerm(t);
    // プリセットの語彙をそのまま使う（正規表現から素の語を取り出す）
    for (const re of entityGoal.strong) pushTerm(plainWord(re));
  }
  const endless = searchPhrase.replace(EARLY_END_RE, ' ');
  // 「すぐに勝利する」の「勝利」は終わらせ方で、別のできごとではない。
  const otherEvent = event && EVENTS.some((e) => e.re.test(endless));
  const timeState = !preset && !literal && !entityGoal && !otherEvent && !restoresState &&
    (/\s/.test(raw) || !isIdentifierLikeQuery(raw));
  const aboutTime = timeState && (!ELAPSED_RE.test(searchPhrase) || RUNS_OUT_RE.test(searchPhrase)) && !endless.replace(TIME_CONTEXT_RE, '');
  const earlyEnd = aboutTime && EARLY_END_RE.test(searchPhrase);
  const countsDown = earlyEnd || (aboutTime && TIME_STATE_RE.test(searchPhrase));
  if (earlyEnd) for (const t of EARLY_END_TERMS) pushTerm(t);
  if (!entityTerms.length || earlyEnd) {
    for (const t of expanded) {
      if (t.weight >= 0.6) pushTerm(t.word);
    }
  }

  /* ── 文脈 ── */
  const contextTerms = [];
  if (event) for (const t of event.terms) contextTerms.push(t);
  if (entityGoal && entityGoal.id === 'gacha') contextTerms.push('reward', 'drop', 'box');
  if (action && (action.id === 'increase' || action.id === 'decrease')) contextTerms.push('reward', 'apply', 'update');

  /* ── 足りないもの ── */
  const missing = [];
  if (raw.length < 2 && !SINGLE_CHAR_CJK_CONCEPTS.has(raw)) missing.push('text');
  if (!entityTerms.length) missing.push('entity');
  if (!action && !literal) missing.push('action');

  const expect = expectationOf(action ? action.id : null, entityGoal ? entityGoal.id : null);

  const mergedExpects = Object.assign(
    {},
    entityGoal ? entityGoal.expects : (parsedGoal ? parsedGoal.expects : null),
  );
  if (expect.memory.includes('store')) mergedExpects.store = true;
  if (action?.id === 'increase' && entityTerms.length > 0) mergedExpects.increase = true;
  if (expect.control.includes('compare')) mergedExpects.compare = true;
  if (countsDown) mergedExpects.countdown = true;
  if (expect.calls.length) mergedExpects.call = true;
  if (expect.steps && expect.steps.includes('arithmetic')) mergedExpects.numeric = true;

  let compiledGoal = null;
  if (parsedGoal) {
    const ownerOnly = (word) => !!entityGoal && OWNER_TERMS.has(String(word || '').toLowerCase());
    const mergedExtraTerms = (parsedGoal.extraTerms || []).map((term) =>
      (ownerOnly(term?.word) ? { ...term, weight: Math.min(OWNER_WEIGHT, term.weight ?? 1) } : term));
    const seenTerm = new Map();
    for (let i = 0; i < mergedExtraTerms.length; i++) {
      const lower = String(mergedExtraTerms[i]?.word || '').toLowerCase();
      if (!seenTerm.has(lower)) seenTerm.set(lower, i);
    }
    for (const term of literal || parsedGoal?.scopedTerms || restoresState ? [] : entityTerms) {
      const lower = term.toLowerCase();
      if (ownerOnly(lower) && seenTerm.has(lower)) continue;
      if (seenTerm.has(lower)) {
        const idx = seenTerm.get(lower);
        const existing = mergedExtraTerms[idx];
        if (!existing || typeof existing !== 'object') {
          mergedExtraTerms[idx] = { word: term, weight: 1 };
        } else if (existing.weight == null || existing.weight < 1) {
          mergedExtraTerms[idx] = Object.assign({}, existing, { weight: 1 });
        }
        continue;
      }
      seenTerm.set(lower, mergedExtraTerms.length);
      mergedExtraTerms.push({ word: term, weight: ownerOnly(lower) ? OWNER_WEIGHT : 1 });
    }
    const queryMeta = { action: action ? action.id : null, event: event ? event.id : null, ...(fixedOperation ? { fixedOperation } : {}) };
    compiledGoal = entityGoal
      ? Object.assign({}, entityGoal, {
          text: raw,
          extraTerms: mergedExtraTerms,
          free: false,
          isPreset: !!preset || !isIdentifierLikeQuery(raw),
          expects: mergedExpects,
          query: queryMeta,
        })
      : Object.assign({}, parsedGoal, {
          extraTerms: mergedExtraTerms,
          expects: mergedExpects,
          query: queryMeta,
        });
  }

  if (restoresState && compiledGoal) {
    const affirmativeTerms = expandTerms(affirmativeRestorePhrase(raw)).filter(restoreQueryTerm);
    compiledGoal = { ...compiledGoal,
      text:raw,
      persistenceDirection:'input',
      persistenceSubject:affirmativeTerms.filter(t => t.word.length >= 3).map(t => t.word.toLowerCase()).slice(0, 24),
      strong:[...compiledGoal.strong, ...PERSISTENCE_INPUT_TERMS],
      extraTerms:affirmativeTerms,
    };
  }
  const query = {
    ...(preset ? {} : {userPhrase:true}),
    text: raw,
    entity: {
      terms: entityTerms,
      goal: entityGoal ? entityGoal.id : null,
      label: entityGoal ? pick(entityGoal.ja, entityGoal.en) : (entityTerms[0] || null),
      icon: entityGoal ? entityGoal.icon : null,
    },
    event: event ? { id: event.id, label: pick(event.ja, event.en), terms: event.terms } : null,
    action: action ? action.id : null,
    ...(fixedOperation ? { fixedOperation } : {}),
    actionLabel: action ? pick(action.ja, action.en) : null,
    dataflow: { shape: expect.shape, steps: expect.steps || [] },
    context: { terms: contextTerms },
    sink: sinkOf(action ? action.id : null, entityGoal ? entityGoal.id : null),
    expect: { calls: expect.calls, control: expect.control, memory: expect.memory, constants: expect.constants },
    /* 既存の探索系（rank.js / pinpoint.js）にそのまま渡せる形も添える */
    goal: compiledGoal,
    confident: !missing.length,
    missing,
  };
  return query;
}

/* 正規表現から、探し語として使える素の文字を取り出す。取れなければ null。 */
function plainWord(re) {
  const src = String(re.source || '')
    .replace(/\\b/g, '')
    .replace(/^\^|\$$/g, '');
  if (/[[\](){}|*+?.\\]/.test(src)) return null;
  return src.length >= 2 ? src : null;
}

/* プリセットごとの、確実に使える探し語。正規表現から取り出せないものを補う。 */
const GOAL_TERMS = {
  hp: ['hp', 'health', 'life', '体力'],
  'battle-money': ['battle money', 'combat funds', 'money', 'cash', 'お金', '所持金'],
  attack: ['attack', 'atk', 'power', '攻撃'],
  defense: ['defense', 'def', 'armor', '防御'],
  damage: ['damage', 'dmg', 'ダメージ'],
  money: ['coin', 'gold', 'money', 'currency', 'gem', '所持金'],
  gacha: ['gacha', 'lottery', 'draw', 'summon', 'ガチャ'],
  purchase: ['purchase', 'premium', 'vip', 'subscription', 'payment', 'billing', 'receipt'],
  login: ['login', 'auth', 'token', 'session'],
  ads: ['noAds', 'removeAds', 'adFree', 'ad', 'interstitial', 'rewarded', '広告'],
  save: ['save', 'persist', 'userdefaults', 'セーブ'],
  network: ['http', 'api', 'request', 'session'],
  score: ['score', 'point', 'ranking', 'スコア'],
  medal: ['medal', 'medals', 'medalCount', 'メダル'],
  level: ['level', 'exp', 'experience', 'xp', 'レベル'],
  stamina: ['stamina', 'energy', 'スタミナ'],
  mp: ['mp', 'mana', '魔力'],
  ammo: ['ammo', 'ammunition', '弾薬'],
  lives: ['lives', '残機'],
  resource: ['fuel', 'food', '資源', '燃料', '食料'],
  item: ['item', 'inventory', 'equip', 'アイテム'],
  anticheat: ['cheat', 'tamper', 'jailbreak', 'integrity'],
  speed: ['speed', 'moveSpeed', 'velocity', '移動速度', 'スピード', '速度'],
  cooldown: ['cooldown', 'recast', 'cd', 'クールダウン'],
  crypto: ['encrypt', 'decrypt', 'cipher', 'aes', 'rsa', 'license', 'key', '暗号', '復号', '鍵'],
};

function goalTerms(id) { return Object.hasOwn(GOAL_TERMS, id) ? GOAL_TERMS[id] : null; }

/**
 * 問い合わせを一文で説明する。「そう受け取りました」を利用者に見せるため。
 * ここで初めて日本語（または英語）になる。
 */
export function describeQuery(q) {
  if (!q) return '';
  const entity = q.entity.label || (q.entity.terms.length ? q.entity.terms[0] : null);
  const action = q.actionLabel;
  const where = q.event ? q.event.label : null;

  if (!entity && !action) {
    return pick('何を知りたいのか、まだ読み取れていません。', 'The goal is not clear yet.');
  }
  const ja = [];
  if (where) ja.push(where + 'に');
  if (entity) ja.push(entity + 'が');
  ja.push((action || pick('関わる', 'is involved')) + pick('ところを探します。', ''));
  const en = [];
  if (entity) en.push(entity);
  en.push(action || 'is involved');
  if (where) en.push('at ' + where);
  return pick(ja.join(''), 'Looking for where ' + en.join(' ') + '.');
}

/**
 * 問い合わせを、探索の手順に開く。AI エージェントと決定的エンジンの両方が同じ計画を使う。
 *
 * @returns {Array<{step, tool, args, why}>}
 */
export function queryPlan(q) {
  if (!q) return [];
  const plan = [];
  const terms = q.entity.terms.slice(0, 8);
  if (terms.length) {
    plan.push({ step: 'strings', tool: 'search_strings', args: { any: terms },
      why: 'entity' });
    plan.push({ step: 'names', tool: 'search_functions', args: { any: terms },
      why: 'entity' });
  }
  if (q.context.terms.length) {
    plan.push({ step: 'context', tool: 'search_strings', args: { any: q.context.terms.slice(0, 8) },
      why: 'context' });
  }
  if (q.expect.calls.length) {
    plan.push({ step: 'calls', tool: 'find_callers_of', args: { any: q.expect.calls },
      why: 'expected-call' });
  }
  if (q.dataflow.shape === SHAPES.RMW) {
    plan.push({ step: 'rmw', tool: 'find_read_modify_write', args: { terms },
      why: 'expected-dataflow' });
  }
  if (q.expect.control.includes('branch')) {
    plan.push({ step: 'branch', tool: 'find_branching_on', args: { terms }, why: 'expected-control' });
  }
  plan.push({ step: 'verify', tool: 'slice_backward', args: {}, why: 'proof' });
  return plan;
}

export { SHAPES };
