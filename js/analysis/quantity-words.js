// @ts-check
/* 数量の呼び名。質問の語（日本語・英語）と、プログラムの中で同じ数量に付く語を結ぶ。
 *
 * ここに書いてよいのは、どのゲームやアプリでも通じる普通の言葉だけ。
 * 特定のアプリの名前・キー・クラス名は書かない。照合はエンジンが行う
 * （cpp/src/analysis/member_rank.cpp。単語単位で、"ship" は "hp" に当たらない）。
 * 1 つの質問には最初に当たった 1 行だけを使う。 */

/** @type {ReadonlyArray<{id:string, asks:RegExp, words:string[], goal?:string}>} */
export const QUANTITIES = Object.freeze([
  { id:'exp', asks:/経験値|\bxp\b|\bexp\b|experience/i, words:['exp', 'xp', 'experience', '経験'], goal:'level' },
  { id:'level', asks:/レベル|\blevel\b|\blv\b/i, words:['level', 'lv', 'lvl', 'levels', 'レベル'], goal:'level' },
  { id:'hp', asks:/体力|\bhp\b|ヒットポイント|health|ライフ|\bhit\s*points?\b/i, words:['hp', 'health', 'life', 'hitpoints', 'hit point', 'hit points', 'hits', 'hull', '体力', 'ライフ', 'ヒットポイント'], goal:'hp' },
  { id:'mp', asks:/\bmp\b|マナ|魔力|\bmana\b|マジックポイント|\b(?:magic|spell)\s*points?\b/i, words:['mp', 'mana', 'magic', 'magic point', 'magic points', 'spell point', 'spell points', '魔力', 'マナ'], goal:'mp' },
  { id:'money', asks:/所持金|お金|資金|通貨|コイン|ゴールド|\bcoins?\b|money|gold|wallet|cash|credits?/i, words:['money', 'gold', 'coin', 'coins', 'cash', 'credit', 'credits', 'fund', 'funds', 'currency', 'wallet', 'balance', 'cashback', 'cash back', 'キャッシュバック', '所持金', 'お金', '資金', 'コイン', 'ゴールド', '通貨'], goal:'money' },
  { id:'food', asks:/食料|食糧|満腹度|空腹|\bfood\b|\bhunger\b/i, words:['food', 'foods', 'ration', 'rations', 'hunger', 'satiety', '食料', '食糧', '満腹度', '空腹'], goal:'resource' },
  { id:'reputation', asks:/評判|名声|reputation|\bfame\b/i, words:['reputation', 'fame', 'renown', '評判', '名声'] },
  { id:'ammo', asks:/弾薬|弾数|残弾|\bammo\b|\bammunition\b/i, words:['ammo', 'ammunition', 'bullet', 'bullets', 'shells', '弾薬', '残弾', '弾数'], goal:'ammo' },
  { id:'lives', asks:/残機|\blives\b/i, words:['lives', 'extra life', 'extra lives', '残機'], goal:'lives' },
  { id:'armor', asks:/アーマー|防具|装甲|\barmou?r\b/i, words:['armor', 'armour', 'アーマー', '防具', '装甲'], goal:'defense' },
  { id:'shield', asks:/シールド|\bshields?\b/i, words:['shield', 'shields', 'シールド'], goal:'defense' },
  { id:'stamina', asks:/スタミナ|行動力|エネルギー|\bstamina\b|\benergy\b/i, words:['stamina', 'energy', 'fatigue', 'スタミナ', '行動力', 'エネルギー'], goal:'stamina' },
  { id:'score', asks:/スコア|得点|\bscore\b/i, words:['score', 'scores', 'スコア', '得点'], goal:'score' },
  { id:'medal', asks:/メダル|\bmedals?\b/i, words:['medal', 'medals', 'メダル'], goal:'medal' },
  { id:'gem', asks:/ジェム|ダイヤ|\bgems?\b|\bdiamonds?\b|\bjewels?\b/i, words:['gem', 'gems', 'diamond', 'diamonds', 'jewel', 'jewels', 'crystal', 'crystals', 'ジェム', 'ダイヤ'] },
  { id:'fuel', asks:/燃料|\bfuel\b/i, words:['fuel', '燃料'], goal:'resource' },
  // "resource" alone nearly always names files in a program, so only the Japanese word is a label.
  { id:'resource', asks:/資源|\bresources?\b/i, words:['資源'], goal:'resource' },
  { id:'durability', asks:/耐久度|耐久値|\bdurability\b/i, words:['durability', '耐久度', '耐久値', '耐久'] },
  { id:'oxygen', asks:/酸素|\boxygen\b/i, words:['oxygen', '酸素'] },
  { id:'points', asks:/勝利点|ポイント|\bpoints\b/i, words:['points', 'victory points', '勝利点', 'ポイント'] },
  { id:'bonus', asks:/ボーナス|\bbonus\b/i, words:['bonus', 'ボーナス'] },
  { id:'time', asks:/残り時間|制限時間|\btime\s*(?:left|limit|remaining)\b/i, words:['time', 'timer', 'time left', 'remaining', 'seconds', '残り時間', '制限時間', '時間', 'タイム'] },
]);

/* REG-MEMBER-COMPOUND (tests/member-label-rank.test.mjs): 日本語は単語の間に空白がなく、
 * 「ライフルの残弾」は「ライフ」（体力）に、「マナーモード」は「マナ」（魔力）に当たっていた。
 * 数量の語を含むだけの別の言葉。質問とプログラム内の文言の両方で、先に取り除く。
 * 語の途中で切らない：「ドライフ」は「ハードライフ」の体力まで消していた。 */
export const UNRELATED = Object.freeze(['ライフル', 'ライフサイクル', 'ライフライン', 'ライフスタイル', 'ライフセーバー', 'ドライフルーツ', 'ドライフラワー', 'ドライフード',
  'マナー', 'マナティ', 'ダイヤル', 'ダイヤグラム', 'ログレベル', 'トップレベル', '経験則',
  'エンドポイント', 'チェックポイント', 'ブレークポイント', 'ブレイクポイント', 'ウェイポイント', 'アクセスポイント', 'マウントポイント', 'エントリポイント', 'エントリーポイント',
  'タイムライン', 'タイムスタンプ', 'タイムゾーン', 'タイムアウト', 'ランタイム', 'リアルタイム']);
/* REG-MEMBER-TECH-LEVEL (tests/member-label-rank.test.mjs): BattleCats の「レベル」で、
 * `low_level_alloc.cc` と `i < prev->levels` の隣の項目が根拠として並んだ。段階や階層を
 * 表す技術用語で、ゲームの値ではない。goals.js の level.avoid と同じ語を、2 語の組として渡す。
 * `clearLowerLevel` のように別の語が付く名前は対象にしない。 */
const LEVEL_OF = ['low', 'log', 'verbosity', 'battery', 'zoom', 'compression', 'mip', 'mipmap', 'window', 'api', 'feature', 'debug', 'error',
  'warning', 'trace', 'severity', 'nesting', 'indent', 'volume', 'audio', 'sound', 'brightness', 'detail', 'lod', 'security', 'permission',
  'access', 'privilege', 'trust', 'isolation'];
/* `prevLevel` や `gainOneLevel` はゲームの値なので、この 2 語は複数形（階層の数）だけを外す。 */
const LEVELS_OF = ['prev', 'few'];
export const UNRELATED_PAIRS = Object.freeze([...LEVEL_OF.flatMap(word => [`${word} level`, `${word} levels`]), ...LEVELS_OF.map(word => `${word} levels`),
  // "title.mp4" is a film, not magic points (REG-MEMBER-ASSET).
  'mp 3', 'mp 4']);
const UNRELATED_RE = new RegExp(`${UNRELATED.join('|')}|\\b(?:(?:${LEVEL_OF.join('|')})(?:[\\s_-]+|->)levels?|(?:${LEVELS_OF.join('|')})(?:[\\s_-]+|->)levels)\\b`, 'gi');

/** Ids of the quantity a question names; a purpose button may cover several. */
export function quantitiesOf(goal) {
  if (goal?.id === 'battle-money') return ['money'];
  if (!goal || goal.literalLabel || goal.scopedTerms) return [];
  if (goal.isPreset !== false && !goal.query) return QUANTITIES.filter((q) => q.goal === goal.id).map((q) => q.id);
  // `coinCount` or `healthCheck` is the name of one thing, not a quantity.
  const text = (goal.text ?? '').replace(UNRELATED_RE, ' ').replace(/\s+/g, ' ').trim();
  if (/^\S*(?:[_.:/-]|[a-z0-9][A-Z])\S*$/.test(text)) return [];
  // REG-QUANTITY-HEAD (tests/member-label-rank.test.mjs): "logger level reader"
  // asks for a reader. In an English phrase the last noun is the subject.
  const words = /^[\x20-\x7e]+$/.test(text) ? text.replace(/(?:\s+(?:amount|count|total|value|balance)|(?<!\b(?:hit|magic|spell))\s+points?)$/i, '').split(/\s+/) : [];
  const subject = words.length > 1 ? words.slice(-2).join(' ') : text;
  const asked = QUANTITIES.find((q) => (words.length < 2 ? q.asks : new RegExp(`(?:${q.asks.source})$`, 'i')).test(subject));
  return asked ? [asked.id] : [];
}

/**
 * Whether a purpose button without a label word of its own (damage, attack)
 * still asks for a stored amount. A typed phrase such as "lifetime count" only
 * contains a word of such a purpose and names something else.
 */
export function asksForAmount(goal) {
  return !!goal && goal.isPreset !== false && !goal.literalLabel && !goal.scopedTerms
    && goal.expects?.numeric === true && goal.expects.store === true;
}
