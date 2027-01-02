/*
 * 「何を調べたいですか？」 — 目的から入るための語彙。
 *
 * 初心者は関数名を知らない。知っているのは「攻撃力を増やしたい」「コインを調べたい」
 * という目的だけ。そこでまず目的を受け取り、それをバイナリの中で探せる形
 * （語の並び ＋ 期待される命令の形）に翻訳する。
 *
 * ここは語彙だけを持ち、点数付けはしない（点数は rank.js）。
 * 日本語で書かれたアプリと英語で書かれたアプリの両方を想定して、
 * どちらの語も入れてある。
 *
 * 大事な注意: ここに並んでいるのは「手がかりの語」であって「正解」ではない。
 * 語が一致しただけでは何も証明しない。証明の材料は参照関係と命令の実在（rank.js）。
 */
import { NON_ASCII_RE, hasMandatoryNonAscii } from './analysis/common/regex-source.js';
import { pick } from './i18n.js';
import { rustV0Callable } from './rtti.js';

/*
 * 目的 1 つぶん。
 *   terms   … 手がかりの語。strong は具体的な語、weak はよくある一般語。
 *   expects … その目的の処理なら「命令の形として」何が出るはずか。
 *             numeric: 数値計算がある / store: 値を書き換える /
 *             compare: しきい値と比べる / call: ほかを呼ぶ
 */
/*
 * REG-STATISTICS-TEXT (tests/goal-own-code.test.mjs). A line of a record screen,
 * such as 「1プレイあたりの…合計HP」 or "Average damage per game", counts what
 * happened in past games. The screen that lists such lines was the answer for HP
 * and attack, and another one for damage and score.
 */
const STATISTICS_TEXT = /(?:プレイ|バトル|ゲーム|試合|1戦)(?:あたり|での)[^\r\n]{0,80}(?:平均|最高|合計|最多)[^\r\n]{0,40}|(?:\b|_)(?:average|total|most|highest|best)(?:\b|_)[^\r\n]{0,40}(?:\b|_)per[\s_-]+(?:game|play|match|battle|run)(?:\b|_)/i;

// REG-QUERY-HOMONYM (tests/wasm-query-rank.test.mjs): SceneStore
// could outrank saveGameProgress. Require a persistence object for
// "store" in names and fields, including typed query expansions.
const PERSISTENCE_STORES = [
  /\b(?:data|state|progress|preferences?|session)[\s_-]*store\b/i,
  /\bstore[\s_-]*(?:data|state|progress|preferences?|session)\b/i,
];

export const GOALS = [
  {
    id: 'hp', ja: 'HP・体力', en: 'HP / health', icon: '❤️',
    // REG-QUERY-HOMONYM (tests/wasm-query-rank.test.mjs): MissionHitPoint2
    // names HP like the field vocabulary does. Leave hitPointer unrelated.
    strong: [/\bhp\b/i, /ＨＰ/, /\bhit[\s_-]*points?\b/i, /\bhit[\s_-]*points?\d/i,
      /ヒットポイント/, /health/i, /\blife\b/i, /体力/, /ライフ/, /耐久/],
    weak: [/damage/i, /ダメージ/, /heal/i, /revive/i, /回復/, /死亡/, /\bdie\b/i],
    /*
     * health は体力とは限らない。広告 SDK の死活監視（healthCheck）や
     * 端末情報（healthPercentile）まで拾うと、HP を探した人に
     * IronSource の通信設定が並ぶ。同じことが lifecycle / lifetime にも起きる。
     */
    avoid: [
      /health[\s_-]*(check|monitor|status|state|report|percentile|kit|store|data|probe|endpoint)/i,
      /life[\s_-]*(cycle|time|span|line)/i,
      // REG-QUERY-NOISE (tests/wasm-query-rank.test.mjs): short labels
      // embedded in punctuation or phonetic byte noise (Hp!v, ykʬHp)
      // do not say HP. Leave Japanese prefixes and numeric formats intact.
      /hp(?:![a-z]$|`$)|[a-z][ɐ-˿]hp\b/i,
      // REG-QUERY-NOISE: spaced dollar-wrapped data can contain a
      // camel-case "Hp" by accident. Preserve ordinary "$ HP + 3 $" copy.
      /^\$[^$\s]{4,}[#^~\[\]|][^$\r\n]+\$$/i,
      /battery[\s_-]*(?:health|life)/i,
      /(?:half|shelf)[\s_-]*life/i,
      /(?:hp|health|hit[\s_-]*points?|life)[\s_\\/-]*(bar|label|gauge|view|icon|meter|slider|text|ui|effects?|animation)\b/i,
      STATISTICS_TEXT,
    ],
    expects: { numeric: true, store: true, compare: true },
  },
  {
    id: 'attack', ja: '攻撃力', en: 'Attack power', icon: '⚔️',
    strong: [/attack/i, /\batk\b/i, /power/i, /strength/i, /攻撃/, /こうげき/, /威力/],
    weak: [/damage/i, /weapon/i, /skill/i, /武器/, /スキル/],
    avoid: [
      /power[\s_-]*(?:info|state|mode|sav(?:e|ing)|supply|management|battery|adapter|source|of[\s_-]*(?:2|two|10|ten)|consumption|usage|budget|button|key|off|on|thermal|up[\s_-]*self[\s_-]*test)/i,
      /(?:signal|wifi|password|encryption|blur|shadow)[\s_-]*strength/i,
      /\b(?:(?:c|name)[\s_-]*)?str[\s_-]*(?:len|size|buf|ptr|cpy|cmp)\b/i,
      STATISTICS_TEXT,
    ],
    expects: { numeric: true, store: true },
  },
  {
    id: 'defense', ja: '防御力', en: 'Defence', icon: '🛡️',
    strong: [/defen[cs]e/i, /\bdef\b/i, /armor|armour/i, /resist/i, /アーマー/, /防御/, /ぼうぎょ/, /耐性/],
    weak: [/\bguard\b/i, /\bshield\b/i, /盾/],
    avoid: [
      /(?:scope|raii|unlock|lock)[\s_-]*guard/i,
      /driver[\s_-]*shield/i,
      /(?:body|fixture|shape|type)[\s_-]*def/i,
      // REG-DEFINITION (tests/goal-own-code.test.mjs): the Def of ConstDefMast and
      // BlockPaddingSchemeDef is a definition, not a character's defence. "Weapon
      // Def +5" on the screen is one: a value follows it.
      /(?:const(?:ant)?|scheme|struct|class|joint|macro|proto|table|column|field|func(?:tion)?|item|unit|weapon|skill|thing|object)[\s_-]*defs?\b(?!\s*[:+%=\d])/i,
      STATISTICS_TEXT,
      /(?:completion|callback|handler|memory|code|cipher)[\s_-]*block/i,
      /block[\s_-]*(?:size|count|index|offset)/i,
      /irresistible/i,
    ],
    expects: { numeric: true, store: true },
  },
  {
    id: 'damage', ja: 'ダメージ計算', en: 'Damage calculation', icon: '💥',
    strong: [/damage/i, /\bdmg\b/i, /ダメージ/, /被弾/],
    weak: [/critical/i, /\bhit\b/i, /attack/i, /クリティカル/, /命中/],
    avoid: [
      // REG-QUERY-HOMONYM: only exclude the hit-point span, so
      // applyDamageToHitPoints still matches its independent damage term.
      /hit[\s_-]*(?:test|slop|points?|area|region|rect|bounds)/i,
      /white|hitch|match[\s_-]*iterator/i,
      // REG-QUERY-NOISE: cache telemetry, transport failures and codec
      // diagnostics refer to hits, attacks or damaged streams.
      /hit[\s_-]*or[\s_-]*miss[\s_-]*(?:log|stat)|redirects?\s+hit\s+(?:max|limit)/i,
      /(?:rollback|replay|timing|downgrade)[\s_-]*attack|damaged\s+(?:(?:lz|input|compressed)\s+)?(?:stream|file|archive|buffer)\b/i,
      /cache[\s_-]*hit/i,
      // REG-QUERY-NOISE: an attack menu or a hit-type enum is UI metadata.
      /attack[\s_-]*(?:menu|button|icon)|hit[\s_-]*type(?:[\s_-]+hit)?/i,
      /critical[\s_-]*(?:section|error|log|alert|failure|level)/i,
      STATISTICS_TEXT,
    ],
    expects: { numeric: true, store: true, compare: true },
  },
  {
    id: 'money', ja: '所持金・コイン', en: 'Money and coins', icon: '🪙',
    strong: [/\bcoin/i, /\bgold\b/i, /\bgems?\b/i, /diamond/i, /crystal/i, /jewel/i, /money/i, /currency/i, /wallet/i,
      /コイン/, /ゴールド/, /所持金/, /お金/, /ジェム/, /石/, /通貨/],
    weak: [/\bbalance\b/i, /\bamount\b/i, /\bprice\b/i, /\bcost\b/i, /残高/, /金額/],
    /*
     * `currency` は `concurrency` の中にも入っている。これを外さないと
     * 所持金を探した人の首位が IronSource の
     * `useWaterfallLifecycleHolderConcurrency` になる（実際になっていた）。
     * `bid_floor_currency` のほうは綴りは正しいが、広告の入札下限額であって
     * ゲームの所持金ではないので、語ごと外す。
     */
    avoid: [
      /(?:multi[\s_-]*)?concurren(cy|t)/i,
      /\bbid[\s_-]*floor(?:[\s_-]*(?:currency|price|amount|usd|cpm|ecpm|value|rate)\b|\w*)/i,
      /\blocale\b|\bnslocale\b|currency[\s_-]*(?:identifier|code|symbol|formatter)|number[\s_-]*formatter/i,
      /price[\s_-]*floor(?:[\s_-]*(?:currency|price|amount|usd|cpm|ecpm|value|rate)\b|\w*)/i,
      /costume|acoustic|coincid(?:e|ent|ence)/i,
      /(?:white|load|audio|stereo|color|channel)[\s_-]*balance/i,
    ],
    expects: { numeric: true, store: true, compare: true },
  },
  {
    id: 'gacha', ja: 'ガチャ・抽選', en: 'Gacha / loot', icon: '🎰',
    strong: [/gacha/i, /lottery/i, /\bdraw\b/i, /summon/i, /ガチャ/, /抽選/, /召喚/],
    weak: [/\brate\b/i, /probability/i, /\brare\b/i, /reward/i, /確率/, /レア/, /排出/],
    avoid: [
      /generat(?:e|ed|es|or)|iterat(?:e|ed|es|or)|operat(?:e|ed|es|or)|separat(?:e|ed|es)|accelerat(?:e|ed|es)|migrat(?:e|ed|es)|integrat(?:e|ed|es)|accurate|strategy|infrared|rarely/i,
      /(?:frame|sample|bit|refresh|baud|heart|tick|error|hit|miss|deceleration|data|sampling|polling)[\s_-]*rate/i,
      /enumerate[\s_-]*interfaces/i,
      /draw[\s_-]*(?:call|rect|in[\s_-]*rect|mesh|sprite|text|image|line|path|layer|buffer|pass|order|mode|index(?:ed)?|array|element|primitive|vertex|quad|triangle|canvas|context|surface|texture|shadow|view|node|gizmo|batch)/i,
      /(?:Marketing[\s_-]*Ad|Ad[\s_-]*Unit|Ad[\s_-]*View|Ad[\s_-]*Banner|Ad[\s_-]*Interstitial|Ad[\s_-]*Rewarded)[^\r\n]{0,256}?draw\b/i,
    ],
    expects: { numeric: true, call: true },
  },
  {
    id: 'purchase', ja: '購入・課金', en: 'Purchases', icon: '💳',
    strong: [/purchase/i, /payment/i, /billing/i, /receipt/i, /storekit/i, /\biap\b/i,
      /in[\s_-]?app/i, /\bsku\b/i, /entitlement/i, /transaction/i,
      /subscrib\w*/i, /subscription/i, /premium/i, /\bvip\b/i,
      /課金/, /購入/, /決済/, /レシート/, /プレミアム/, /サブスク/],
    weak: [/price/i, /product/i, /restore/i, /価格/, /商品/],
    avoid: [
      /(?:ca|sql|sqlite|db|database|realm|core[\s_-]*data|begin|commit|rollback|write|read)[\s_-]*transaction/i,
      /restore[\s_-]*(?:g[\s_-]*state|state|context|window|view|frame|layout|focus|graphics|matrix|transform)/i,
      /(?:event|topic|channel|pub[\s_-]*sub|observable|stream|notification|signal|redis|mqtt)[\s_-]*subscrib\w*/i,
      /subscrib\w*[\s_-]*(?:event|topic|channel|observer|listener|callback)/i,
    ],
    expects: { call: true, compare: true },
  },
  {
    id: 'login', ja: 'ログイン・認証', en: 'Login', icon: '🔑',
    strong: [/login/i, /logout/i, /sign_?in/i, /auth/i, /credential/i, /password/i, /token/i,
      /ログイン/, /認証/, /パスワード/],
    weak: [/account/i, /session/i, /user_?id/i, /アカウント/, /会員/],
    avoid: [
      /author(?:s|ed|ing|ship|itative)?/i,
      // Word or camelCase start only: without it `last token` (l-AST TOKEN in
      // `_lastTokenResponse`) was treated as a parser token and hidden.
      /(?:\b|(?<=[a-z])(?=[A-Z]))(?:[Tt]okeniz\w*|[Ll]exer|[Pp]arser|[Ss]yntax|[Jj]son|JSON|[Xx]ml|XML|[Aa]st|AST)[\s_-]*(?:token|Token|TOKEN)/,
      /token[\s_-]*(?:izer|ize|type|kind|stream)/i,
      /(?:url|audio|capture|media|playback)[\s_-]*session/i,
      /\b(?:ar|vr|wc)[\s_-]*session/i,
    ],
    expects: { call: true, compare: true },
  },
  {
    id: 'ads', ja: '広告', en: 'Advertising', icon: '📺',
    strong: [/remove[\s_-]*ads?/i, /no[\s_-]*ads?/i, /ad[\s_-]*free/i, /hide[\s_-]*ads?/i, /disable[\s_-]*ads?/i,
      /広告(?:を)?(?:消|非表示|削除|オフ|除去|なし)/,
      /interstitial/i, /rewarded/i, /banner_?ad/i, /広告/,
      /admob/i, /unityads/i, /applovin/i, /ironsource/i, /vungle/i, /tapjoy/i],
    weak: [/\bads?\b/i, /impression/i, /campaign/i],
    avoid: [/\bad[\s_-]*hoc\b/i],
    expects: { call: true },
  },
  {
    id: 'save', ja: 'セーブ・保存', en: 'Save data', icon: '💾',
    // REG-SAVE-DATA: preserve GameState::Save and PlayerProfile::Save
    // without giving every unrelated "save" or progress indicator a vote.
    // REG-RANK-MASK (tests/wasm-auto-rank.test.mjs): optional groups
    // or a second separator disable the native prefilter for every preset.
    strong: [/(?:gamestate|player|playerstate|profile|settings|progress|game)(?:::|:|\/|\.)save\b/i,
      /(?:gamestate|player|playerstate|profile|settings|progress)[\s_-]*save\b/i,
      /save[\s_-]*(?:data|file|game|progress)/i, /game[\s_-]*save/i, /autosave/i, /nskeyedarchiv/i,
      /セーブ/, /保存/, /記録/],
    weak: [/\bwrite[\s_-]*to\b/i, /\b(?:write|writeto)[\s_-]*(?:disk|file|data|preferences)/i, /persist/i,
      /(?:game|player|load|save)[\s_-]*progress/i, /進行状況/, /user[\s_-]*defaults?/i, ...PERSISTENCE_STORES],
    avoid: [
      /restore|store[\s_-]*kit|store[\s_-]*front|store[\s_-]*view/i,
      // REG-SAVE-DATA: the mask admits "write to" with one variable
      // separator. Check the destination here so "write to log" stays out.
      /\bwrite[\s_-]*to\b(?![\s_-]*(?:disk|file|data|preferences))/i,
      // REG-QUERY-HOMONYM: "+[UICKeyChainStore dataForKey:]" forms
      // "store data" across its owner and selector. Block only the owner.
      /(?:key[\s_-]*chain|credential|password)[\s_-]*store/i,
      /(?:app|play)[\s_-]*store/i,
      // REG-SAVE-DATA (tests/wasm-query-rank.test.mjs): image-cache
      // writes do not describe game progress. Keep an independent save.
      /(?:image|texture|thumbnail)[\s_-]*cache[\s_:.\/-]*save[\s_-]*(?:data|file)/i,
      /progress[\s_-]*(?:bar|view|indicator|animation|label)/i,
      /(?:power|battery|energy)[\s_-]*sav(?:e|ing)/i,
      /save[\s_-]*(?:g[\s_-]*state|graphics|context|matrix|transform)/i,
    ],
    expects: { call: true, store: true },
  },
  {
    id: 'network', ja: '通信', en: 'Server communication', icon: '🌐',
    strong: [/https?:\/\//i, /nsurlsession/i, /endpoint/i, /\/api\//i, /\/v\d\//i,
      /websocket/i, /request/i, /通信/, /サーバー/],
    weak: [/response/i, /json/i, /header/i, /timeout/i, /接続/],
    avoid: [
      /request[\s_-]*(?:animation[\s_-]*frame|layout|focus|redraw|render|review|permission)/i,
      /(?:table|section|file|mach|elf|zip|png|wav)[\s_-]*header/i,
      /(?:audio|capture|media)[\s_-]*session/i,
      /\b(?:ar|vr|wc)[\s_-]*session/i,
    ],
    expects: { call: true },
  },
  {
    id: 'score', ja: 'スコア', en: 'Score', icon: '🏆',
    strong: [/\bscore\b/i, /ranking/i, /leaderboard/i, /highscore/i, /スコア/, /得点/, /ランキング/],
    weak: [/\bpoint\b/i, /result/i, /record/i, /順位/],
    avoid: [
      /pointer|null[\s_-]*ptr|appoint/i,
      /(?:end|break|check|entry|floating|code|mid|cg|focal|touch)[\s_-]*point/i,
      /(?:audio|video|voice|screen|dns)[\s_-]*record/i,
    ],
    expects: { numeric: true, store: true, compare: true },
  },
  {
    id: 'medal', ja: 'メダル', en: 'Medals', icon: '🏅',
    strong: [/\bmedals?\b/i, /medal[\s_-]*(?:count|amount|total|balance)/i, /メダル/],
    weak: [],
    expects: { numeric: true, store: true },
  },
  {
    id: 'level', ja: 'レベル・経験値', en: 'Level and EXP', icon: '⬆️',
    strong: [/level_?up/i, /\blevel\b/i, /\bexp\b/i, /experience/i, /レベル/, /経験値/, /ランクアップ/],
    weak: [/upgrade/i, /\bgrow\b/i, /\brank\b/i, /強化/, /育成/],
    avoid: [
      /(?:log|verbosity|battery|zoom|compression|mip(?:map)?|window|api|feature|debug|error|warning|trace|severity|nesting|indent|low|volume|audio|sound|brightness|detail|lod|security|permission|access|privilege|trust|isolation)[\s_-]*level/i,
      /\b(?:Marketing[\s_-]*Ad|Ad|Log|Logger|Trace|Debug|Console|Severity)[\w\s_-]{0,32}?Error[^\r\n]{0,256}?level\b/i,
      /\b(?:alloc(?:ator)?|prev->levels|even one level|level\s*>=\s*1|skiplist\w*)\b|lla_skiplist\w*/i,
      /(?:crank|frank|prank|drank|shrank)/i,
      // Protocol labels have an unrelated abbreviation. Keep a separate
      // level or experience term in the same text eligible.
      /\b(?:e[\s_-]+)?exp[\s_-]+master\b/i,
      // REG-QUERY-NOISE (wasm-query-rank): exp in a technical symbol
      // remains unrelated even when followed by an underscore suffix.
      /(?:^|[^a-z0-9])(?:bn[\s_:-]+(?:mod[\s_:-]+)?|mod[\s_:-]+|(?:crypto|rsa|tls|ssl)[\s_:-]+)exp(?:$|[^a-z0-9])/i,
      /(?:^|[^a-z0-9])(?:encryption|crypto|rsa|tls|ssl)[\s_:-]*level(?:$|[^a-z0-9])/i,
      /^_+exp$|^_*(?:expf|expl|exp2|exp10|expm1|frexp|ldexp)[fl]?$/i,
      /\b(?:exp\s*10|exp\s*2|expm1|frexp|ldexp|mod[\s_-]*exp|bn[\s_-]*(?:mod[\s_-]*)?exp|exponent|expect|expand|export|explicit|expression|exception)\b/i,
    ],
    expects: { numeric: true, store: true, compare: true },
  },
  {
    id: 'stamina', ja: 'スタミナ', en: 'Stamina', icon: '⚡',
    strong: [/stamina/i, /energy/i, /\bap\b/i, /スタミナ/, /行動力/],
    weak: [/recover/i, /consume/i, /回復/, /消費/],
    avoid: [
      /low[\s_-]*energy/i,
      /energy[\s_-]*(?:impact|usage|saving|efficiency|consumption|mode|budget|state)/i,
      /\b(?:[cs]\s+)?ap[\s_-]*traffic\b|\bapns\b/i,
    ],
    expects: { numeric: true, store: true, compare: true },
  },
  {
    id: 'item', ja: 'アイテム・所持品', en: 'Items', icon: '🎒',
    strong: [/inventory/i, /item_?id/i, /equipment/i, /アイテム/, /所持品/, /装備/],
    weak: [/\bcount\b/i, /quantity/i, /material/i, /個数/, /素材/],
    avoid: [
      /account|country|discount|encounter/i,
      /(?:menu|tab[\s_-]*bar|bar[\s_-]*button|nav(?:igation)?|tool[\s_-]*bar|list|collection[\s_-]*view|status|accessibility)[\s_-]*items?/i,
      /material[\s_-]*(?:design|shader|texture|pbr|diffuse|specular|albedo|metallic|roughness)/i,
      /\bad[\s_-]*inventory\b/i,
      /(?:Marketing[\s_-]*Ad|Ad[\s_-]*Unit|Ad[\s_-]*User|Ad[\s_-]*Slot|Ad[\s_-]*Request|Ad[\s_-]*Placement)[^\r\n]{0,256}?inventory(?!(?:ing|ed)\b)/i,
    ],
    expects: { numeric: true, store: true },
  },
  {
    id: 'anticheat', ja: 'チート対策・改造検知', en: 'Anti-cheat', icon: '🚨',
    strong: [/jailbreak|jailbroken/i, /cydia/i, /frida(?!y)/i, /substrate/i, /tamper/i,
      /\b(?:rooted|rooting|root[\s_-]*(?:detect|check|guard|jail|access|device|bypass))\b/i, /magisk/i, /ptrace/i, /ssl[\s_-]*pinning/i,
      /integrity/i, /debugger/i, /cheat/i, /改造/, /不正/],
    weak: [/detect/i, /verify/i, /signature/i, /検知/],
    avoid: [
      /secure[\s_-]*(?:text[\s_-]*entry|coding|enclave|connection|socket|transport|cookie|channel)/i,
      /(?:method|type|function|selector|block)[\s_-]*signature/i,
    ],
    expects: { compare: true, call: true },
  },
  {
    id: 'speed', ja: '移動速度・スピード', en: 'Speed / movement', icon: '💨',
    strong: [/\bspeed\b/i, /speed[\s_-]*up/i, /move[\s_-]*speed/i, /velocity/i, /移動速度/, /スピード/, /速度/, /素早さ/],
    weak: [/accel/i, /\bpace\b/i, /\btempo\b/i, /\bwalk\b/i, /\brun\b/i, /敏捷/],
    avoid: [
      /white[\s_-]*space|coordinate[\s_-]*space|name[\s_-]*space|work[\s_-]*space|drag[\s_-]*gesture|minimum[\s_-]*distance|run[\s_-]*loop|run[\s_-]*on[\s_-]*(?:shared|main|background|ui)?[\s_-]*thread/i,
      /(?:download|upload|network|transfer|connection|playback|scroll|fan|clock|baud|cpu|gpu|link|write|read|disk|bit)[\s_-]*speed/i,
      /speed[\s_-]*(?:test|dial|limit|bump)/i,
      /(?:angular|scroll|swipe|pan|drag|flick|fling|scroll[\s_-]*view)[\s_-]*velocity/i,
      /velocity[\s_-]*(?:tracker|in[\s_-]*view)/i,
    ],
    expects: { numeric: true, store: true },
  },
  {
    id: 'cooldown', ja: 'クールダウン・CT', en: 'Cooldown', icon: '⏱️',
    strong: [/cool[\s_-]*down/i, /\brecast\b/i, /\bcd\b/i, /クールダウン/, /再使用/],
    weak: [/reload/i, /interval/i, /delay/i, /timer/i, /待機時間/],
    avoid: [
      /\bcd[\s_-]*(?:rom|key|drive|player|track|audio|image|dir|path)\b/i,
      /\b(?:device|type|user|item|error|err|status|state|area|country|lang|shop|store|stage|event|char|unit|card|kind|group|category|mode|result|ret|http|zip|postal|pref|currency|client|server|app|os|platform|model|vendor|media|ad|campaign|promo|coupon|serial|product|order)[\s_-]*cd\b/i,
      /(?:gcd|lcd|bcd|mcd|acd|icd|rcd|ucd)\b/i,
      /(?:retry|reconnect|poll|polling|flush|heartbeat|sync|refresh|ping|animation|debounce|throttle|timeout|date|reload|update|location|banner)[\s_-]*(?:interval|delay)/i,
      /(?:render(?:ing)?|redraw|display|frame)[\s_-]*(?:interval|delay|timer)/i,
      /scheduleUpdateAfterInterval|onReloadInterval|viewability[\w\s-]*|anime[\s_-]*interval|animation[\s_-]*interval|cmtime\w*|repeatable[\s_-]*timer|block[\s_-]*queue|url[\s_-]*request|cache[\s_-]*policy/i,
      /reload[\s_-]*(?:data|table|section|row|view|page|url|webview|config|script)|\bpreload\b|package\.preload/i,
    ],
    expects: { numeric: true, store: true, compare: true },
  },
  {
    id: 'crypto', ja: '暗号化・ライセンス', en: 'Crypto / license', icon: '🔐',
    strong: [/encrypt\w*/i, /decrypt\w*/i, /cipher/i, /\baes\b/i, /\brsa\b/i, /licen[cs]e/i,
      /暗号化?/, /復号/, /ライセンス/, /鍵/, /キー/],
    weak: [/\bcrypto\b/i, /\bhmac\b/i, /\bsha(?:1|256|512)\b/i, /\bkey\b/i, /serial/i, /activation/i, /署名/],
    avoid: [
      /(?:key[\s_-]*(?:board|code|down|up|press|event|pad|chain|frame|path|window|word|value|binding|map|name|index|id|set|list|store|storage)|primary[\s_-]*key|foreign[\s_-]*key|sort[\s_-]*key|cache[\s_-]*key|hot[\s_-]*key|shortcut[\s_-]*key|enter[\s_-]*key|escape[\s_-]*key|arrow[\s_-]*key|meta[\s_-]*key|shift[\s_-]*key|ctrl[\s_-]*key)/i,
      /(?:キー(?:ボード|入力|操作|バインド|コード|フレーム|ワード)|ホットキー|ショートカットキー)/,
      /(?:mit|apache|bsd|gpl|lgpl|mpl|isc|zlib|open[\s_-]*source|third[\s_-]*party|copyright|notice|spdx)[\s_-]*licen[cs]e/i,
      /licen[cs]e[\s_-]*(?:text|file|notice|header|agreement|url|link|page|view|dialog)/i,
    ],
    expects: { call: true, compare: true, crypto: true },
  },
  /*
   * REG-MORE-QUANTITIES (tests/goal-more-quantities.test.mjs). Magic points,
   * ammunition, lives and supplies are what many games are about, but the
   * overview had no goal for them: asc and cdogs-sdl name their ammunition, and
   * typing the word put the function first while the overview never showed it.
   * Only words of games; the avoided ones are file formats, libraries and verbs.
   */
  {
    id: 'mp', ja: 'MP・魔力', en: 'MP / mana', icon: '🔮',
    strong: [/\bmp\b/i, /ＭＰ/, /\bmana\b/i, /\b(?:magic|spell)[\s_-]*points?\b/i, /魔力/, /マナ/],
    weak: [],
    avoid: [/マナー|マナティ/, /\bmp[\s_-]*(?:3|4|eg|media|movie|player|volume|now|music|remote)/i],
    expects: { numeric: true, store: true, compare: true },
  },
  {
    id: 'ammo', ja: '弾薬・残弾', en: 'Ammunition', icon: '🔫',
    strong: [/\bammo\b/i, /\bammunition\b/i, /弾薬/, /残弾/, /弾数/],
    weak: [/\bbullets?\b/i],
    avoid: [/bullet[\s_-]*(?:physics|collision|dynamics|soft|3|lists?|points?)/i],
    expects: { numeric: true, store: true, compare: true },
  },
  {
    id: 'lives', ja: '残機', en: 'Lives', icon: '🕹️',
    strong: [/\b(?:extra|remaining|bonus)[\s_-]*(?:life|lives)\b/i, /\blives\b/i, /残機/],
    weak: [],
    avoid: [/\blives[\s_-]+(?:in|at|on|under|here|there|inside|outside|next|with|for)\b/i, /\b(?:it|he|she|that|which|who|our|their|your|save[sd]?|human)[\s_-]+lives\b/i],
    expects: { numeric: true, store: true, compare: true },
  },
  {
    id: 'resource', ja: '資源・燃料・食料', en: 'Fuel and food', icon: '🛢️',
    strong: [/資源/, /燃料/, /食料/, /食糧/, /\bfuel\b/i, /\bfood\b/i, /\brations?\b/i],
    weak: [],
    expects: { numeric: true, store: true, compare: true },
  },
];

/* ── 値（フィールド）の名前をあてるための語彙 ────────────────
 *
 * 上の strong / weak は「画面に出る文言」を想定して書いてある。ところが
 * メンバ変数の名前はそれとは書き方がまるで違う。
 *
 *     文言:   「HP が足りません」「ダメージ %d」
 *     変数名:  _hp  _currentHP  m_hitPoint  hpMax
 *
 * さらに厄介なのは `\bhp\b` が `_hp` に当たらないこと（`_` は単語の文字なので
 * 単語の境目にならない）。これを直さないと、いちばん効くはずの
 * 「クラス表に書いてある名前」がまるごと素通りしてしまう。
 *
 * そこで名前を正規化してから当てる。`_currentHP` → `current hp`。
 * ついでに「今の値なのか、上限なのか、初期値なのか」（役割）も見る。
 * HP を増やしたい人が触りたいのは `hp` であって `maxHp` ではないので、
 * ここを見分けられるかどうかで「1 位が正解かどうか」が変わる。
 */

/** 先頭のアンダースコアのみを除いた生の綴りを返す（大小文字・m_/s_/g_・末尾 _ は保持）。 */
export function stripLeadingUnderscores(name) {
  if (typeof name !== 'string') return '';
  return name.trim().replace(/^_+/, '');
}

/** `_currentHP` → `current hp`。当てはめはすべてこの形に対してやる。 */
const NORMALIZE_FIELD_NAME_CACHE = new Map();
const NORMALIZE_FIELD_NAME_CACHE_MAX = 65536;

export function normalizeFieldName(name) {
  if (typeof name !== 'string') return '';
  const cached = NORMALIZE_FIELD_NAME_CACHE.get(name);
  if (cached !== undefined) return cached;
  const result = normalizeFieldNameUncached(name);
  if (NORMALIZE_FIELD_NAME_CACHE.size >= NORMALIZE_FIELD_NAME_CACHE_MAX) {
    NORMALIZE_FIELD_NAME_CACHE.clear();
  }
  NORMALIZE_FIELD_NAME_CACHE.set(name, result);
  return result;
}

function normalizeFieldNameUncached(name) {
  let s = NON_ASCII_RE.test(name) ? name.normalize('NFC') : name;
  s = s.replace(/^_+/, '').replace(/^m_/i, '').replace(/^s_/i, '').replace(/^g_/i, '');
  // camelCase / PascalCase を分ける。HPValue → HP Value のように連続大文字も守る。
  if (NON_ASCII_RE.test(s)) {
    s = s.replace(/([\p{Ll}\p{N}])([\p{Lu}])/gu, '$1 $2')
      .replace(/([\p{Lu}]+)([\p{Lu}][\p{Ll}])/gu, '$1 $2')
      .replace(/[_\-.]+/g, ' ')
      .replace(/([\p{L}])([\p{N}])/gu, '$1 $2');
  } else {
    s = splitAsciiIdentifier(s)
      .replace(/[\-.]+/g, ' ')
      .replace(/([A-Za-z])([0-9])/g, '$1 $2');
  }
  return s.replace(/\s+/g, ' ').trim().toLowerCase();
}

/** 基本的な英語の単数形・複数形ゆれ（coin/coins, gem/gems, item/items, point/points 等）を吸収する。 */
function singularizeToken(w) {
  if (!w || w.length < 4 || !/^[a-z]+$/.test(w)) return w;
  if (w.endsWith('ies') && w.length >= 5) return w.slice(0, -3) + 'y';
  if (/(?:ss|us|is)$/.test(w)) return w;
  if (/(?:ch|sh|x|z)es$/.test(w) && w.length >= 5) return w.slice(0, -2);
  if (w.endsWith('s')) return w.slice(0, -1);
  return w;
}

/** 開いた名前 haystack の中に、開いた語の並び needle がそのまま入っている全位置を返す。 */
function wordSequenceMatches(haystack, needle) {
  const h = ' ' + haystack + ' ';
  const n = ' ' + needle + ' ';
  const out = [];
  let pos = 0;
  while (pos <= h.length - n.length) {
    const idx = h.indexOf(n, pos);
    if (idx < 0) break;
    out.push(idx);
    pos = idx + 1;
    if (out.length >= 8) break;
  }
  if (out.length) return out;
  const needleTokens = needle.split(' ').filter(Boolean);
  if (!needleTokens.length) return out;
  const needleStems = needleTokens.map(singularizeToken);
  const hTokens = [];
  for (const m of haystack.matchAll(/\S+/g)) {
    hTokens.push({ start: m.index, stem: singularizeToken(m[0]) });
  }
  if (hTokens.length < needleStems.length) return out;
  for (let i = 0; i <= hTokens.length - needleStems.length; i++) {
    let ok = true;
    for (let j = 0; j < needleStems.length; j++) {
      if (hTokens[i + j].stem !== needleStems[j]) { ok = false; break; }
    }
    if (ok) {
      out.push(hTokens[i].start);
      if (out.length >= 8) break;
    }
  }
  return out;
}

/** needle の語のうち、avoid 範囲の外で何割が haystack に入っているか。 */
function wordCoverage(haystack, needle, blocked = [], stems = true) {
  const words = needle.split(' ').filter(Boolean);
  if (!words.length) return 0;
  const have = new Set();
  for (const match of haystack.matchAll(/\S+/g)) {
    if (!overlaps(blocked, match.index, match[0].length)) {
      have.add(match[0]);
      if (!stems) continue;
      const stem = singularizeToken(match[0]);
      if (stem !== match[0]) have.add(stem);
    }
  }
  let hit = 0;
  for (const w of words) {
    if (have.has(w) || (stems && have.has(singularizeToken(w)))) hit++;
  }
  return hit / words.length;
}

/* 値の役割。同じ「hp」でも、今の値・上限・初期値では意味がまるで違う。 */
const ROLE_RULES = [
  { role: 'max', re: /(?:\b(?:max|maximum|limit|cap|upper|full)\b|総|最大)/ },
  { role: 'min', re: /(?:\b(?:min|minimum|lower)\b|最小)/ },
  { role: 'base', re: /(?:\b(?:base|(?<!\buser\s)default|initial|init|origin|original|start|starting)\b|素|基本|初期)/ },
  { role: 'delta', re: /(?:\b(?:delta|diff|add|bonus|buff|modifier|mod|rate|ratio|percent)\b|倍率|補正)/ },
  { role: 'count', re: /(?:\b(?:count|num|number|times|total|len|length|size)\b|回数|個数)/ },
  { role: 'flag', re: /\b(?:is|has|can|should|enabled|flag)\b/ },
  { role: 'current', re: /(?:\b(?:cur|current|now|present)\b|現在|今)/ },
];

/**
 * その名前が「今の値」なのか「上限」なのかを見分ける。
 * 何も付いていなければ 'plain'（＝素の値。たいていこれが本命）。
 */
export function fieldRole(name) {
  const s = normalizeFieldName(name);
  for (const r of ROLE_RULES) if (r.re.test(s)) return r.role;
  return 'plain';
}

/*
 * 目的ごとの、変数名としての語彙と、期待される型。
 *
 *   strong  … その目的の値なら、まずこの語が入っている
 *   weak    … 入っていることもある、程度
 *   type    … 'number'（整数か小数）/ 'bool' / 'text' / 'any'
 *   prefer  … 望ましい役割。ここが合うと上がり、外れると下がる。
 */
const FIELD_VOCAB = {
  hp: {
    strong: [/\bhp\b/, /\bhps\b/, /\bhealth\b/, /\bhit ?points?\b/, /\blife\b/, /\blives\b/,
      /体力/, /ライフ/, /耐久/],
    weak: [/\bvitality\b/, /\bvit\b/, /\bdurability\b/],
    type: 'number', prefer: ['plain', 'current'],
  },
  attack: {
    strong: [/\battack\b/, /\batk\b/, /\bpower\b/, /\bstrength\b/, /\bstr\b/, /\boffen[cs]e\b/,
      /攻撃/, /威力/],
    weak: [/\bdamage\b/, /\bdmg\b/, /\bweapon\b/],
    type: 'number', prefer: ['plain', 'current'],
  },
  defense: {
    strong: [/\bdefen[cs]e\b/, /\bdef\b/, /\barmou?r\b/, /\bresist(ance)?\b/, /\bguard\b/,
      /防御/, /アーマー/, /耐性/],
    weak: [/\bshield\b/, /\bblock\b/],
    type: 'number', prefer: ['plain', 'current'],
  },
  damage: {
    strong: [/\bdamage\b/, /\bdmg\b/, /ダメージ/],
    weak: [/\bcritical\b/, /\bcrit\b/, /\bhit\b/],
    type: 'number', prefer: ['plain', 'delta'],
  },
  money: {
    strong: [/\bcoins?\b/, /\bgold\b/, /\bgems?\b/, /\bdiamonds?\b/, /\bcrystals?\b/, /\bjewels?\b/, /\bmoney\b/, /\bcurrency\b/,
      /\bwallet\b/, /\bcash\b/, /\bcredits?\b/, /\bbalance\b/,
      /コイン/, /ゴールド/, /所持金/, /ジェム/, /通貨/],
    weak: [/\bamount\b/, /\bprice\b/, /\bcost\b/, /\bstone\b/],
    type: 'number', prefer: ['plain', 'current'],
  },
  gacha: {
    strong: [/\bgacha\b/, /\blottery\b/, /\bsummon\b/, /\bdraw\b/, /ガチャ/, /抽選/],
    weak: [/\brate\b/, /\bprobability\b/, /\bchance\b/, /\brarity\b/, /\bweight\b/],
    type: 'number', prefer: ['plain'],
  },
  purchase: {
    strong: [/\bpurchase\b/, /\bpayment\b/, /\bbilling\b/, /\breceipt\b/, /\bstore ?kit\b/,
      /\biap\b/, /\bin ?app\b/, /\bsku\b/, /\bentitlements?\b/, /\btransaction\b/,
      /\bproduct\b/, /\bsubscrib\w*\b/, /\bsubscription\b/, /\bpremium\b/, /\bvip\b/,
      /課金/, /購入/, /プレミアム/, /サブスク/],
    weak: [/\bprice\b/, /\bstore\b/, /\bpaid\b/],
    type: 'any', prefer: ['plain'],
  },
  login: {
    strong: [/\blogin\b/, /\bauth\b/, /\btoken\b/, /\bpassword\b/, /\bcredential\b/,
      /\bsession\b/, /\baccount\b/, /ログイン/, /認証/],
    weak: [/\buser\b/, /\buid\b/, /\bprofile\b/],
    type: 'any', prefer: ['plain'],
  },
  ads: {
    strong: [/\bno ?ads?\b/, /\bremove ?ads?\b/, /\bad ?free\b/, /\bhide ?ads?\b/, /\bdisable ?ads?\b/,
      /\bads?\b/, /\binterstitial\b/, /\brewarded\b/, /\bbanner\b/, /\badmob\b/, /広告/],
    weak: [/\bimpression\b/, /\bplacement\b/],
    type: 'any', prefer: ['plain'],
  },
  save: {
    strong: [/\bsave\b/, /\bsave ?data\b/, /\bpersist\b/, /\barchive\b/, /\buser ?defaults?\b/,
      /セーブ/, /保存/],
    weak: [/\bstorage\b/, /\bcache\b/, /\bfile\b/, ...PERSISTENCE_STORES],
    type: 'any', prefer: ['plain'],
  },
  network: {
    strong: [/\burl\b/, /\bendpoint\b/, /\brequest\b/, /\bresponse\b/, /\bhost\b/, /\bapi\b/,
      /\bsession\b/, /通信/],
    weak: [/\btimeout\b/, /\bretry\b/, /\bheader\b/],
    type: 'any', prefer: ['plain'],
  },
  score: {
    strong: [/\bscore\b/, /\bhigh ?score\b/, /\branking\b/, /\brank\b/, /スコア/, /得点/],
    weak: [/\bpoints?\b/, /\brecord\b/, /\bresult\b/],
    type: 'number', prefer: ['plain', 'current'],
  },
  medal: {
    strong: [/\bmedals?\b/, /メダル/],
    weak: [],
    type: 'number', prefer: ['plain', 'current', 'count'],
  },
  level: {
    strong: [/\blevel\b/, /\blv\b/, /\blvl\b/, /\bexp\b/, /\bexperience\b/, /レベル/, /経験値/],
    weak: [/\brank\b/, /\bgrade\b/, /\bstage\b/],
    type: 'number', prefer: ['plain', 'current'],
  },
  stamina: {
    strong: [/\bstamina\b/, /\benergy\b/, /\bap\b/, /\bsp\b/, /\bfuel\b/, /スタミナ/, /行動力/],
    weak: [/\brecover\b/, /\bconsume\b/],
    type: 'number', prefer: ['plain', 'current'],
  },
  item: {
    strong: [/\bitems?\b/, /\binventory\b/, /\bequip(ment)?\b/, /\bbag\b/, /アイテム/, /所持品/, /装備/],
    weak: [/\bcount\b/, /\bquantity\b/, /\bstock\b/, /\bmaterial\b/],
    type: 'any', prefer: ['plain'],
  },
  mp: {
    strong: [/\bmp\b/, /\bmana\b/, /\b(?:magic|spell) ?points?\b/, /魔力/, /マナ(?!ー|ティ)/],
    weak: [],
    type: 'number', prefer: ['plain', 'current'],
  },
  ammo: {
    strong: [/\bammo\b/, /\bammunition\b/, /弾薬/, /残弾/, /弾数/],
    weak: [/\bbullets?\b/],
    type: 'number', prefer: ['plain', 'current', 'count'],
  },
  lives: {
    strong: [/\blives\b/, /\bextra ?(?:life|lives)\b/, /残機/],
    weak: [],
    type: 'number', prefer: ['plain', 'current', 'count'],
  },
  resource: {
    strong: [/\bfuel\b/, /\bfoods?\b/, /\brations?\b/, /資源/, /燃料/, /食料/, /食糧/],
    weak: [],
    type: 'number', prefer: ['plain', 'current', 'count'],
  },
  anticheat: {
    strong: [/\bjailbreak\b/, /\bjailbroken?\b/, /\bfrida\b/, /\btamper(ed)?\b/, /\b(?:rooted|rooting|root[\s_-]*(?:detect|check|guard|jail|access|device|bypass))\b/i,
      /\bmagisk\b/, /\bptrace\b/, /\bssl ?pinning\b/, /\bintegrity\b/, /\bcheat(ing)?\b/,
      /\bdebugger\b/, /改造/, /不正/],
    weak: [/\bdetect(ed)?\b/, /\bverified\b/, /\bvalid\b/],
    type: 'bool', prefer: ['flag', 'plain'],
  },
  speed: {
    strong: [/\bspeed\b/, /\bmove ?speed\b/, /\bvelocity\b/, /\bvel\b/, /\bagility\b/, /\bagi\b/,
      /移動速度/, /スピード/, /速度/, /素早さ/],
    weak: [/\baccel(eration)?\b/, /\bpace\b/, /\bwalk ?speed\b/, /\brun ?speed\b/],
    type: 'number', prefer: ['plain', 'current'],
  },
  cooldown: {
    strong: [/\bcool ?down\b/, /\brecast\b/, /\bcd\b/, /クールダウン/, /再使用/],
    weak: [/\breload\b/, /\binterval\b/, /\bdelay\b/, /\btimer\b/],
    type: 'number', prefer: ['plain', 'current'],
  },
  crypto: {
    strong: [/\bencrypt\w*\b/, /\bdecrypt\w*\b/, /\bcipher\b/, /\baes\b/, /\brsa\b/, /\blicen[cs]e\b/,
      /\bcrypto\b/, /暗号/, /復号/, /ライセンス/, /鍵/, /キー/],
    weak: [/\bhmac\b/, /\bsha\s*\d+\b/, /\bkey\b/, /\biv\b/, /\bsalt\b/, /\bserial\b/, /\bactivation\b/],
    type: 'any', prefer: ['plain'],
  },
};

export function fieldVocab(goalId) { return Object.hasOwn(FIELD_VOCAB, goalId) ? FIELD_VOCAB[goalId] : null; }

/**
 * 変数の名前が、その目的にどれだけ当てはまるか。
 *
 * @returns {{score:number, term:string, exact:boolean, role:string, literal?:boolean,
 *   sequence?:boolean, words?:boolean, exactTier?:string|null, isPluralMatch?:boolean}|null}
 */
export function matchField(goal, name) {
  const lookup = lookupForAutoGoal(goal);
  if (lookup) return lookup.field(name);
  if (!goal || !name) return null;
  // REG-RUST-V0-NAME: search the words of a mangled symbol, not its spelling.
  if (rustV0Callable(name)) name = normalizeCallableName(name);
  const norm = normalizeFieldName(name);
  if (!norm) return null;
  const role = fieldRole(name);
  if (goal.literalLabel) {
    const nfcName = NON_ASCII_RE.test(name) ? name.normalize('NFC') : name;
    const nfcNorm = NON_ASCII_RE.test(norm) ? norm.normalize('NFC') : norm;
    const rawExact = nfcName.toLowerCase() === goal.literalLabel.toLowerCase();
    const m = goal.strong?.[0]?.exec(nfcNorm);
    if (!rawExact && !m) return null;
    const exact = rawExact || m?.[0] === nfcNorm;
    return { score:exact?1.2:1, term:goal.literalLabel, exact, role, literal:true, sequence:!exact,
      words:false, exactTier:exact?'normalized':null, isPluralMatch:false };
  }
  const vocab = Object.hasOwn(FIELD_VOCAB, goal.id) ? FIELD_VOCAB[goal.id] : null;
  let best = null;
  /*
   * 変数名にも「同じつづりの別の言葉」は出る。normalizeFieldName が
   * `_lifeCycleHolder` を「life cycle holder」に開くので、文字列と同じ物差しで外せる。
   * ここを素通しにすると、HP を探した人に IronSource の
   * `waterfallLifeCycleHolder` が出る（実際に出ていた）。
   */
  const blocked = avoidSpans(goal, norm);
  const consider = (
    score,
    term,
    exact,
    literal,
    sequence,
    at,
    words,
    matchLength = null,
    exactTier = null,
    isPluralMatch = false,
  ) => {
    if (at != null && overlaps(blocked, at, matchLength ?? String(term).length)) return;
    if (!best || score > best.score) {
      best = {
        score,
        term,
        exact: !!exact,
        role,
        literal: !!literal,
        sequence: !!sequence,
        words: !!words,
        exactTier: exactTier || null,
        isPluralMatch: !!isPluralMatch,
      };
    }
  };

  if (vocab) {
    for (const re of vocab.strong) {
      for (const m of allMatches(re, norm, blocked.length)) {
        // 名前がその語だけでできている（`_hp` → `hp`）なら、これ以上ない一致
        const whole = norm === m.text.trim();
        consider(whole ? 1 : 0.75, m.text, whole, false, false, m.at);
      }
    }
    for (const re of vocab.weak) {
      for (const m of allMatches(re, norm, blocked.length)) {
        consider(0.4, m.text, false, false, false, m.at);
      }
    }
  }
  /*
   * 打ち込まれた言葉そのもの。
   *
   * これが無いと、`adController` と打った人に `_adController` を返せない
   * — それどころか語彙に「request」が入っているせいで、
   * `allowConcurrentAssetResourceLoadingRequests` を探しているのに
   * `_requestTimeout` を「確定」と言い切る、という最悪の外し方をする。
   * 名前がそのまま一致しているなら、それ以上の証拠は無い。
   *
   * 比較は normalizeFieldName どうしで行う。`adController` は
   * 「ad controller」に開かれるので、文字列のまま比べても永久に一致しない。
   */
  const asked = goal.isPreset ? '' : normalizeFieldName(goal.text);
  if (asked && asked.length >= 2) {
    if (norm === asked) {
      const rawName = stripLeadingUnderscores(name);
      const rawQuery = stripLeadingUnderscores(goal.text);
      const tier = rawName && rawName === rawQuery ? 'spelling' : 'normalized';
      consider(1.2, goal.text, true, true, false, 0, false, asked.length, tier, false);
    } else {
      let matchedSeq = false;
      // The exact typed words outrank a plural/singular variant (stem match,
      // since 2026-11-26): for `generic param`, `_auctionResponseGenericParam`
      // must beat `_genericParams`. A stem-only sequence is reported as a
      // vocabulary-strength match, not as the literal typed sequence.
      const exactWords = (' ' + norm + ' ').includes(' ' + asked + ' ');
      for (const askedAt of wordSequenceMatches(norm, asked)) {
        if (overlaps(blocked, askedAt, asked.length)) continue;
        if (exactWords) consider(1.0, goal.text, false, true, true, askedAt, false, asked.length, null, false);
        else consider(0.9, goal.text, false, false, false, askedAt, false, asked.length, null, true);
        matchedSeq = true;
        break;
      }
      if (!matchedSeq) {
        const cover = wordCoverage(norm, asked, blocked);
        const exactCover = wordCoverage(norm, asked, blocked, false);
        const askedAllTokens = asked.split(' ').filter(Boolean);
        const askedLongTokens = askedAllTokens.filter((w) => w.length >= 2);
        const hasSingleCharPrefix = askedAllTokens.length > askedLongTokens.length && askedAllTokens[0].length === 1;
        const normLongTokens = norm.split(' ').filter((w) => w.length >= 2);
        if (hasSingleCharPrefix && askedLongTokens.length >= 1) {
          if (cover >= 0.99 && normLongTokens.length <= askedLongTokens.length) {
            consider(0.75, goal.text, false, false, false, null, false, null, null, exactCover < 0.99);
          } else if (cover >= 0.99 && normLongTokens.length > askedLongTokens.length) {
            consider(0.45 * (askedLongTokens.length / normLongTokens.length), goal.text, false, false, false, null, false, null, null, exactCover < 0.99);
          }
        } else {
          // All typed words present only through a plural/singular variant
          // (`session tasks` vs `downloadTaskSession`) is a vocabulary-strength
          // match, not the literal typed words.
          if (cover >= 0.99 && exactCover >= 0.99) consider(0.95, goal.text, false, true, false, null, true, null, null, false);
          else if (cover >= 0.99) consider(0.85, goal.text, false, false, false, null, false, null, null, true);
          else if (cover >= 0.6) consider(0.45 * cover, goal.text, false, true, false, null, false, null, null, exactCover < 0.6);
        }
      }
    }
  }

  // 自由入力（プリセットにない目的）は、入力から開いた語で当てる
  for (const term of goal.extraTerms || []) {
    const w = normalizeFieldName(term.word);
    if (!w || (w.length < 2 && !SINGLE_CHAR_CJK_CONCEPTS.has(w))) continue;
    const exactTerm = (' ' + norm + ' ').includes(' ' + w + ' ');
    for (const at of wordSequenceMatches(norm, w)) {
      if (overlaps(blocked, at, w.length)) continue;
      consider((norm === w ? 0.95 : 0.7) * (term.weight || 1), term.word, norm === w, false, false, at, false, w.length, null, !exactTerm);
      break;
    }
  }
  if (!best && !vocab) {
    // プリセットの文言用の語彙でも一応見る（日本語名の変数など）
    const m = matchText(goal, norm);
    if (m) consider(m.score * 0.6, m.term, false);
  }
  if (!best) return null;

  /*
   * 役割による上下。「今の値」が本命で、「上限」「初期値」は別物。
   * ただし打ち込まれた名前そのものが一致しているなら、上下しない
   * （`maxHp` を探している人に、`maxHp` を「上限だから」と下げる意味はない）。
   */
  if (!best.literal && !(best.isPluralMatch && best.term === goal.text)) {
    const prefer = (vocab && vocab.prefer) || ['plain'];
    if (prefer.includes(best.role)) best.score *= 1;
    else if (best.role === 'max' || best.role === 'base' || best.role === 'min') best.score *= 0.45;
    else if (best.role === 'delta' || best.role === 'count') best.score *= 0.7;
    else best.score *= 0.85;
  }
  best.score = Math.min(1, best.score);
  return best;
}

/**
 * 目的が期待している型に、その値の型が合っているか。
 * @returns {'fit'|'conflict'|'unknown'}
 */
export function typeFits(goal, type) {
  const lookup = lookupForAutoGoal(goal);
  if (lookup) return lookup.type(type);
  if (!goal || !type) return 'unknown';
  const want = (Object.hasOwn(FIELD_VOCAB, goal.id) ? FIELD_VOCAB[goal.id].type : null) || 'any';
  if (want === 'any') return 'unknown';
  const kind = type.kind;
  if (want === 'number') {
    if (kind === 'int' || kind === 'float') {
      // BOOL（1 バイトの char）は数値ではあるが、HP や所持金ではない
      if (type.bool && type.bytes === 1) return 'conflict';
      return 'fit';
    }
    if (kind === 'bool' || kind === 'object' || kind === 'cstring' || kind === 'class' ||
        kind === 'selector' || kind === 'block' || kind === 'pointer') return 'conflict';
    return 'unknown';
  }
  if (want === 'bool') {
    if (kind === 'bool' || (kind === 'int' && type.bytes === 1)) return 'fit';
    if (kind === 'object' || kind === 'float' || kind === 'cstring' || kind === 'class' ||
        kind === 'selector' || kind === 'block' || kind === 'pointer') return 'conflict';
    return 'unknown';
  }
  if (want === 'text') {
    if (kind === 'object' && (!type.className || /String/i.test(type.className))) return 'fit';
    if (kind === 'cstring') return 'fit';
    if (kind === 'int' || kind === 'float') return 'conflict';
  }
  return 'unknown';
}

/**
 * セレクタ（メソッド名）が、その値のアクセサかどうか。
 *   hp / isHp        → getter
 *   setHp:           → setter
 */
export function accessorKind(sel, fieldName) {
  if (!sel || !fieldName) return null;
  const plain = String(fieldName).replace(/^_+/, '');
  const s = String(sel).replace(/:$/, '');
  const sLower = s.toLowerCase();
  const bases = [plain];
  // Hungarian ivar naming: mMinor / m_minor -> minor
  if (/^m(?=[A-Z])/.test(plain)) bases.push(plain.slice(1));
  else if (/^m_+[A-Za-z]/.test(plain)) bases.push(plain.replace(/^m_+/, ''));
  for (const base of bases) {
    if (!base) continue;
    if (s === base || sLower === base.toLowerCase()) return 'getter';
    const cap = base.charAt(0).toUpperCase() + base.slice(1);
    const setter = 'set' + cap;
    if (s === setter || sLower === setter.toLowerCase()) return 'setter';
    if (s === 'is' + cap || sLower === ('is' + cap).toLowerCase()) return 'getter';
  }
  return null;
}

// Scoped presets are explicit investigations, not extra automatic categories.
const BATTLE_FUNDS_GOAL = {
    id: 'battle-money', ja: '戦闘中のお金', en: 'Battle funds', icon: '🪙',
    scopedTerms: true,
    strong: [/\b(?:battle|combat|in[ -]match) (?:funds?|cash|money|currency)\b/i,
      /\b(?:defeat|kill|deploy|spawn|enemy|unit)\b[^.!?]{0,28}\b(?:money|cash|funds?)\b/i,
      /(?:敵|撃破|出撃|配備|戦闘|バトル)[^。！？]{0,18}(?:所持金|お金|資金)|戦闘資金/],
    weak: [/\bmoney\b/i, /\bcash\b/i, /\bcash[ -]?back\b/i, /\bafford\w*\b/i, /所持金|お金|キャッシュバック|資金/],
    avoid: [/\b(?:premium|payment|billing|subscription|checkout|membership|telemetry)\b/i,
      /課金|決済|プレミアム|会員/],
    expects: { numeric:true, store:true, compare:true },
  };
export const BATTLE_FUNDS_CHECKS = Object.freeze([
  /\b(?:premium|payment|billing|subscription|checkout|membership|wallet|telemetry|login|shop|analytics|ads?)\b|課金|決済|プレミアム|会員/i,
  /\b(?:battle|combat|in[ -]match|deploy|spawn|enemy)\b|戦闘|バトル|撃破|出撃|配備/i,
]);
export function goalById(id) { return id === BATTLE_FUNDS_GOAL.id ? BATTLE_FUNDS_GOAL : GOALS.find((g) => g.id === id) || null; }

export function goalLabel(goal) {
  if (!goal) return '';
  if (goal.free) return goal.text;
  return pick(goal.ja, goal.en);
}

/*
 * 自由入力を手がかりの語に開く辞書。
 * 「敵にダメージを与える処理」と書かれても、バイナリの中にあるのは damage / dmg。
 * 日本語 → 実際に埋まっていそうな語、の橋渡しをする。
 */
export const SINGLE_CHAR_CJK_CONCEPTS = new Set(['鍵', '石', '金', '敵']);

const JA_VERB_SUFFIX_RE = /(?:したい|見たい|知りたい|探したい|増やす|増える|減らす|減る|消す|消える|変える|変わる|上げる|上がる|下げる|下がる|見る|探す|調べる|する|される|できる|なる|ある|いる|ない|ます|です|場所|処理|関数|方法|ところ)$/;

const SYNONYMS = [
  [/ダメージ|damage|だめーじ/i, ['damage', 'dmg', 'hurt', 'ダメージ']],
  [/攻撃|こうげき|attack|\batk\b/i, ['attack', 'atk', 'attk', '攻撃']],
  [/防御|ぼうぎょ|defense|defence/i, ['defense', 'defence', 'def', '防御']],
  [/体力|\bhp\b|ヒットポイント|health/i, ['hp', 'health', 'life', '体力']],
  [/所持金|お金|資金|通貨|コイン|\bcoins?\b|money|gold|wallet|(?:^|[\s、。])金(?:$|[\s、。をがはにのでへ])/i, ['coin', 'coins', 'gold', 'money', 'currency', 'wallet', '所持金']],
  [/ジェム|(?:課金|魔法|魔晶|聖晶|有償|無償|ガチャ)石|(?:^|[\s、。])石(?:$|[\s、。をがはにのでへ])|\bgems?\b|jewel|diamond|crystal/i, ['gem', 'jewel', 'diamond', 'crystal', 'ジェム']],
  [/ガチャ|gacha|抽選|召喚/i, ['gacha', 'lottery', 'draw', 'summon', 'ガチャ']],
  [/プレミアム|サブスク|premium|\bvip\b|subscrib\w*|subscription/i, ['premium', 'vip', 'subscription', 'subscribe', 'entitlement', 'purchase', 'プレミアム']],
  [/課金|購入|買|purchase|payment|\biap\b|in-?app|\bsku\b|entitlement|storekit|receipt/i, ['purchase', 'payment', 'billing', 'receipt', 'iap', 'inapp', 'sku', 'entitlement', 'storekit', '購入']],
  [/チート|改造|不正|cheat|jailbreak|frida(?!y)|tamper|\b(?:rooted|rooting|root[\s_-]*(?:detect|check|guard|jail|access|device|bypass))\b|magisk|ptrace|sslpinning/i, ['jailbreak', 'frida', 'tamper', 'cheat', 'rooted', 'rooting', 'magisk', 'ptrace', 'sslpinning', '改造', '不正']],
  [/ログイン|login|認証|\bauth(?:enticat\w*|oriz\w*|n|z)?\b/i, ['login', 'auth', 'signin', 'ログイン']],
  [/広告(?:を)?(?:消|非表示|削除|オフ|除去|なし|カット|ブロック)|remove[\s_-]*ads?|no[\s_-]*ads?|ad[\s_-]*free/i, ['noAds', 'removeAds', 'adFree', 'ad', 'ads', '広告']],
  [/広告|\bads?\b/i, ['ad', 'ads', 'interstitial', 'rewarded', '広告']],
  [/セーブ|保存|save/i, ['save', 'persist', 'セーブ']],
  [/通信|サーバ|server|network|\bapi\b/i, ['http', 'api', 'request', 'session', '通信']],
  [/スコア|score|得点/i, ['score', 'point', 'スコア']],
  [/メダル|\bmedals?\b|medal[\s_-]*(?:count|amount|total|balance)/i, ['medal', 'medals', 'medalCount', 'メダル']],
  [/レベル|level|経験値|\bexp\b/i, ['level', 'exp', 'experience', 'レベル']],
  [/スタミナ|stamina|行動力/i, ['stamina', 'energy', 'スタミナ']],
  [/アイテム|item|装備/i, ['item', 'inventory', 'equip', 'アイテム']],
  [/敵|enemy|モンスター|monster/i, ['enemy', 'monster', 'mob', '敵']],
  [/味方|player|プレイヤー|自分/i, ['player', 'user', 'hero', 'プレイヤー']],
  // REG-QUANTITY-WORDS (tests/member-label-rank.test.mjs): 「弾薬」だけでは
  // "ammo" と書かれたプログラムから候補が 1 件も出なかった。
  [/弾薬|弾数|残弾|\bammo\b/i, ['ammo', 'ammunition', '弾薬']],
  [/残機/i, ['lives', '残機']],
  [/食料|食糧/i, ['food', '食料']],
  [/評判|名声|\breputation\b/i, ['reputation', 'fame', '評判']],
  [/^\s*mp\s*$|マナ(?!ー)|魔力|\bmana\b/i, ['mana', 'mp', '魔力']],
  [/シールド|\bshields?\b/i, ['shield', 'シールド']],
  [/時間|time|タイマー|timer/i, ['time', 'timer', 'duration']],
  [/回数|\bcounts?\b|カウント/i, ['count', 'num', 'times']],
  [/移動速度|速度|素早さ|\bspeed\b|スピード|velocity/i, ['speed', 'moveSpeed', 'velocity', '速度', 'スピード']],
  [/クールダウン|再使用|cool[\s_-]*down|\bcd\b|recast/i, ['cooldown', 'recast', 'cd', 'クールダウン']],
  [/暗号化?|復号|ライセンス|鍵|(?:^|[\s、。])キー(?:$|[\s、。をがはにのでへ])|encrypt\w*|decrypt\w*|cipher|\baes\b|\brsa\b|licen[cs]e|\bcrypto\b/i, ['encrypt', 'decrypt', 'cipher', 'aes', 'rsa', 'license', 'crypto', 'key', '暗号', '復号', '鍵']],
  [/確率|probability|\brates?\b/i, ['rate', 'probability', 'chance', '確率']],
];

/** 目的を表す文字を、実際に探す語の並びに開く。 */
export function expandTerms(text) {
  const raw = String(text || '').trim();
  const terms = [];
  const push = (word, weight) => {
    const w = String(word).trim();
    if (w.length < 2 && !SINGLE_CHAR_CJK_CONCEPTS.has(w)) return;
    if (terms.some((x) => x.word.toLowerCase() === w.toLowerCase())) return;
    terms.push({ word: w, weight });
  };

  for (const [re, words] of SYNONYMS) {
    if (re.test(raw)) for (const w of words) push(w, 1);
  }
  // 入力そのものに含まれる単語も、そのまま手がかりにする（弱め）
  for (const token of raw.split(/[\s、。,.:;（）()「」"'/\\|+*]+/)) {
    if (!token || /^[はがのをにでとやもへ]+$/.test(token)) continue;
    if (token.length >= 2 || SINGLE_CHAR_CJK_CONCEPTS.has(token)) push(token, 0.6);
    if (/[ぁ-んァ-ヶ一-龥]/.test(token)) {
      for (const part of token.split(/[はがのをにでとへも]+/)) {
        const cleaned = part.replace(JA_VERB_SUFFIX_RE, '').trim();
        if (cleaned && cleaned !== token && (cleaned.length >= 2 || SINGLE_CHAR_CJK_CONCEPTS.has(cleaned)) && !/^[ぁ-ん]+$/.test(cleaned)) {
          push(cleaned, 0.6);
        } else if (part && part !== token && (part.length >= 2 || SINGLE_CHAR_CJK_CONCEPTS.has(part)) && !/^[ぁ-ん]+$/.test(part)) {
          push(part, 0.6);
        }
      }
    }
  }
  return terms;
}

/**
 * 入力がコード上の識別子（CamelCase / snake_case / _prefix / 複数語）らしいか。
 * 単一の汎用概念語（"coin", "hp", "gold", "score" 等）がプリセットに当たった場合は false とし、
 * SDK 抑制の回避（askedByName）や複数形・同義語の切り落としを防ぐ。
 */
export function isIdentifierLikeQuery(raw) {
  if (typeof raw !== 'string') return false;
  const s = raw.trim();
  if (!s) return false;
  if (/^_/.test(s)) return true;
  if (/[_.:/-]/.test(s)) return true;
  if (/[a-z0-9][A-Z]/.test(s) || /[A-Z]{2,}[a-z]/.test(s)) return true;
  if (/\s+/.test(s)) return true;
  return false;
}

/**
 * 自由入力から目的を組み立てる。
 * 既存のプリセットに強く当てはまるならそれを使い、なければ自由目的として扱う。
 */
export function isSegmentedLabel(label) {
  return /^[\p{L}\p{N}\p{M}]+(?:[ _-]+[\p{L}\p{N}\p{M}]+)*$/u.test(label)
    && !/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u.test(label);
}

function quotedGoal(raw) {
  const pair = /^(?:"([^"\n]+)"|「([^」\n]+)」|“([^”\n]+)”)$/u.exec(raw);
  const rawLabel = pair?.slice(1).find(Boolean)?.trim();
  const literalLabel = rawLabel?.normalize('NFC');
  if (!literalLabel || literalLabel.length < 2 || literalLabel.length > 96) return null;
  const escape = (str) => str.replace(/[.*+?^$${}()|[\]\\]/g, '\\$&');
  // Product or resource names must match as a unit. Let compiler separators
  // (including camelCase normalization) differ without matching a substring
  // of an unrelated identifier. Don't widen CJK/unsegmented labels into tokens.
  const strong = isSegmentedLabel(literalLabel)
    ? [new RegExp('(?<![\\p{L}\\p{N}\\p{M}_])' + literalLabel.split(/[ _-]+/).map(escape).join('[ _-]*') + '(?![\\p{L}\\p{N}\\p{M}_])','iu')]
    : [new RegExp(escape(literalLabel),'iu')];
  return { id:'free', text:raw, ja:literalLabel, en:literalLabel, literalLabel,
    free:true, isPreset:false, strong, weak:[], extraTerms:[], expects:{} };
}

// REG-GOAL-LABEL (tests/ux-review-55-search-relevance.test.mjs):
// Mixed kana such as ろぐイン should select the displayed preset. Compare
// whole labels only, never change a quoted string or part of an identifier.
function labelKey(text) {
  return text.normalize('NFKC').toLowerCase().replace(/[ぁ-ゖ]/g,
    c => String.fromCharCode(c.charCodeAt(0) + 0x60));
}

// Quickstart and Investigate use shorter captions for some purposes.
// Register the same captions without adding scoped goals to automatic scans.
export const GOAL_BUTTON_LABELS = {
  money: ['所持金・コイン', 'Money / coins'],
  network: ['通信・API', 'Network / API'],
  item: ['アイテム・所持品', 'Items / inventory'],
  ads: ['広告', 'Ads'],
  purchase: ['アプリ内購入', 'In-app purchases'],
  level: ['レベル・経験値', 'Level / EXP'],
  cooldown: ['クールダウン', 'Cooldown'],
  speed: ['移動速度', 'Movement speed'],
};

const presetLabels = new Map();
for (const goal of [...GOALS, BATTLE_FUNDS_GOAL]) {
  const captions = GOAL_BUTTON_LABELS[goal.id] || [];
  for (const label of [goal.ja, goal.en, ...goal.ja.split('・'), ...captions]) {
    const key = labelKey(label);
    if (presetLabels.has(key) && presetLabels.get(key) !== goal.id) presetLabels.set(key, null);
    else presetLabels.set(key, goal.id);
  }
}

export function presetLabelId(text) {
  return presetLabels.get(labelKey(text)) ?? null;
}

// REG-QUERY-COMPOUND (tests/wasm-query-rank.test.mjs): expanding "drop rate"
// as independent words returned sampleRate. Keep the compound together in
// the engine dictionary, including its exclusions and supplemental terms.
const DROP_LABEL = /(?:drop|loot)[\s_-]*(?:item[\s_-]*)?(?:rates?|chances?|probability|prob|odds)/i;
const DROP_JA = /(?:ドロップ|ﾄﾞﾛｯﾌﾟ)\s*(?:の\s*)?(?:率|確率|抽選率)/;
const DROP_QUERY = new RegExp('^(?:(?:(?:レア)?アイテム\\s*(?:の\\s*)?)?' + DROP_JA.source
  + '|(?:(?:items?|loot)[\\s_-]*)?' + DROP_LABEL.source + ')$', 'i');

export function parseGoal(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const literal = quotedGoal(raw);
  if (literal) return literal;
  // REG-QUERY-COMPOUND: keep a short question such as "drop rate?"
  // together without stripping a subject such as "packet" or "frame".
  const compound = raw.normalize('NFKC').replace(/[?。!]+$/u, '').trimEnd()
    .replace(/^(?:what(?: is| are|'s)|find|show)\s+(?:the\s+)?/i, '')
    .replace(/を\s*(?:調べる|探す|知りたい|確認する|教えて(?:ください)?)$/u, '').trimEnd();
  // REG-SAVE-DATA: expanding the generic save action as a standalone
  // term also surfaced download locations and PNG encoder messages.
  if (/^(?:セーブ(?:データ)?|save[ _-]+data)$/i.test(compound)) {
    return { ...goalFromPreset('save'), text:raw, scopedTerms:true };
  }
  if (DROP_QUERY.test(compound)) {
    return {
      id:'free', text:raw, free:true, isPreset:false, expects:{}, scopedTerms:true, dropProbability:true,
      strong:[new RegExp('(?<![a-z])' + DROP_LABEL.source + '(?![a-z])', 'i'), DROP_JA],
      // REG-QUERY-COMPOUND: keep exact spelling priority for _dropRate.
      // Block partial word coverage (itemDropCount for item drop rate)
      // only when there is no compound anywhere in the field.
      avoid:[new RegExp('^(?!.*(?:' + DROP_LABEL.source + '|' + DROP_JA.source + ')).+$', 'i'),
        // Frame::DropRate and フレームドロップ率 are transport/display labels.
        new RegExp('(?:frame|packet|network|buffer|message|audio|video|パケット|フレーム|通信|映像)(?:::[a-z0-9_]+)*[\\s_:./-]*(?:の)?(?:'
        + DROP_LABEL.source + '|' + DROP_JA.source + ')', 'i')],
      weak:[], extraTerms:[],
      searchTerms:['ドロップ率', 'ドロップ確率', 'dropRate', 'dropChance', 'dropProbability', 'lootRate', 'lootChance', 'lootOdds'],
    };
  }

  // プリセットの語が入っていれば、その目的として扱う（期待する命令の形まで使える）
  const battleFunds = /(?:戦闘中|バトル中|試合中)[^。！？]{0,18}(?:お金|所持金|資金)|\b(?:battle|combat|in[ -]match) (?:funds?|cash|money|currency)\b/i.test(raw);
  if (battleFunds) return { ...goalFromPreset('battle-money'), text:raw };
  let best = null;
  for (const g of GOALS) {
    const blocked = avoidSpans(g, raw);
    const unblocked = (re) => allMatches(re, raw, blocked.length)
      .some((m) => !overlaps(blocked, m.at, m.text.length));
    let hit = 0;
    for (const re of g.strong) if (unblocked(re)) hit += 2;
    for (const re of g.weak) if (unblocked(re)) hit += 1;
    if (hit > 0 && (!best || hit > best.hit)) best = { goal: g, hit };
  }
  if (!best || best.hit < 2) {
    const labelId = presetLabelId(raw);
    if (labelId) return { ...goalFromPreset(labelId), text:raw };
  }
  const terms = expandTerms(raw);
  if (best && best.hit >= 2) {
    return Object.assign({}, best.goal, {
      text: raw,
      extraTerms: terms,
      free: false,
      isPreset: !isIdentifierLikeQuery(raw),
    });
  }
  return {
    id: 'free', free: true, text: raw,
    ja: raw, en: raw,
    strong: [], weak: [], extraTerms: terms,
    // 自由入力では「どんな命令が出るはず」とは決めつけない
    expects: {},
  };
}

/** プリセットを、自由入力と同じ形に整える。 */
const autoLookups = new WeakMap();
export function bindAutoGoal(goal, lookup) { autoLookups.set(goal, lookup); }
export function lookupForAutoGoal(goal) { return autoLookups.get(goal); }
const autoGoals = new WeakSet();
export function isAutoGoal(goal) { return autoGoals.has(goal); }
// A copy whose matching the engine will answer. The caller's goal stays usable
// for the explicit JavaScript mode.
export function autoQueryGoal(goal) {
  const copy = { ...goal };
  autoGoals.add(copy);
  return copy;
}

export function goalFromPreset(id, { autoWasm = false } = {}) {
  const g = goalById(id);
  if (!g) return null;
  const goal = Object.assign({}, g, { text: pick(g.ja, g.en), extraTerms: [], free: false, isPreset: true });
  if (autoWasm) autoGoals.add(goal);
  return goal;
}

/* ── 「同じつづりだが、別の言葉」を外す ──────────────────────
 *
 * `health` は体力だが、`healthCheck`（サーバの死活監視）の health は体力ではない。
 * 名前としては完璧に一致するので、点の付け方をどう変えても上がってくる。
 * 目的の avoid に当たった範囲を先に取っておき、そこに重なった一致だけを捨てる。
 * 「attack と healthcheck が両方書いてある文字列」の attack までは捨てない。 */

const EMPTY_SPANS = Object.freeze([]);

function buildCombinedOrNull(regexList) {
  if (!regexList.length) return null;
  const parts = [];
  let hasIgnoreCase = false;
  for (let i = 0; i < regexList.length; i++) {
    const re = regexList[i];
    if (re.ignoreCase) hasIgnoreCase = true;
    parts.push(`(?:${re.source})`);
  }
  try {
    return new RegExp(parts.join('|'), hasIgnoreCase ? 'i' : '');
  } catch {
    return null;
  }
}

const PRESET_AVOID_META = new Map();
const PRESET_TERMS_META = new Map();
for (const g of GOALS) {
  if (Array.isArray(g.avoid) && g.avoid.length) {
    const ascii = g.avoid.filter((re) => !hasMandatoryNonAscii(re.source));
    PRESET_AVOID_META.set(g.avoid, {
      len: g.avoid.length,
      ascii,
      asciiCombined: buildCombinedOrNull(ascii),
      fullCombined: buildCombinedOrNull(g.avoid),
    });
  }
  if (Array.isArray(g.strong) && g.strong.length) {
    PRESET_TERMS_META.set(g.strong, {
      len: g.strong.length,
      ascii: g.strong.filter((re) => !hasMandatoryNonAscii(re.source)),
    });
  }
  if (Array.isArray(g.weak) && g.weak.length) {
    PRESET_TERMS_META.set(g.weak, {
      len: g.weak.length,
      ascii: g.weak.filter((re) => !hasMandatoryNonAscii(re.source)),
    });
  }
}

const GLOBAL_RE_CACHE = new WeakMap();
function globalRegExp(re) {
  let g = GLOBAL_RE_CACHE.get(re);
  if (!g) {
    const flags = re.flags.includes('g') ? re.flags : re.flags + 'g';
    g = new RegExp(re.source, flags);
    GLOBAL_RE_CACHE.set(re, g);
  }
  g.lastIndex = 0;
  return g;
}

function avoidSpans(goal, s, isNonAscii = undefined) {
  const avoidList = goal && goal.avoid;
  if (!avoidList || !avoidList.length) return EMPTY_SPANS;
  const meta = PRESET_AVOID_META.get(avoidList);
  let list = avoidList;
  if (meta && meta.len === avoidList.length) {
    const nonAscii = isNonAscii !== undefined ? isNonAscii : NON_ASCII_RE.test(s);
    const pre = nonAscii ? meta.fullCombined : meta.asciiCombined;
    if (pre && !pre.test(s)) return EMPTY_SPANS;
    list = nonAscii ? avoidList : meta.ascii;
  }
  let spans = null;
  for (let i = 0; i < list.length; i++) {
    const g = globalRegExp(list[i]);
    let m;
    while ((m = g.exec(s)) !== null) {
      if (!spans) spans = [];
      spans.push([m.index, m.index + m[0].length]);
      if (m[0].length === 0) g.lastIndex++;
    }
  }
  return spans || EMPTY_SPANS;
}

function overlaps(spans, at, len) {
  for (const [lo, hi] of spans) if (at < hi && at + len > lo) return true;
  return false;
}

/*
 * 外す範囲があるときだけ、2 個目以降の一致も見る。
 * `healthcheck then health` の後ろの health を取りこぼさないため。
 * 外す範囲が無いふつうの目的では、これまでどおり最初の 1 個で止める。
 */
function allMatches(re, s, hasAvoid) {
  if (!hasAvoid) {
    const m = s.match(re);
    return m ? [{ text: m[0], at: m.index }] : [];
  }
  const g = globalRegExp(re);
  const out = [];
  let m;
  while ((m = g.exec(s)) !== null) {
    out.push({ text: m[0], at: m.index });
    if (m[0].length === 0) g.lastIndex++;
    if (out.length >= 8) break;
  }
  return out;
}

/**
 * 文字列 1 本が、その目的にどれだけ当てはまるか。
 *
 * @returns {{score:number, term:string}|null} 当てはまらなければ null
 */
const IDENT_BOUNDARY_CHECK_RE = /[_]|[a-z0-9][A-Z]|[A-Z]{2}[a-z]/;
const IDENT_UNDERSCORE_RE = /_/g;

// REG-GOAL-BOUNDARIES (goals-hygiene-comprehensive.test.mjs): split
// HP2ABCCount at 2|A and C|C in a single pass. Avoid backtracking over
// long uppercase runs. The strings already reside in JS, and the non-ASCII
// path needs ECMAScript Unicode normalization and character properties.
function asciiBreakBeforeUpper(text, i) {
  const prev = text.charCodeAt(i - 1);
  if ((prev >= 97 && prev <= 122) || (prev >= 48 && prev <= 57)) return true;
  const next = text.charCodeAt(i + 1);
  return prev >= 65 && prev <= 90 && next >= 97 && next <= 122;
}

function splitAsciiIdentifier(text) {
  if (!IDENT_BOUNDARY_CHECK_RE.test(text)) return text;
  let from = 0, out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 95) {
      out += text.slice(from, i) + ' ';
      from = i + 1;
    } else if (i && c >= 65 && c <= 90 && asciiBreakBeforeUpper(text, i)) {
      out += text.slice(from, i) + ' ';
      from = i;
    }
  }
  return out + text.slice(from);
}

export function normalizeIdentifierBoundaries(text) {
  if (typeof text !== 'string' || text.length < 2) return text;
  if (NON_ASCII_RE.test(text)) {
    return text.normalize('NFC')
      .replace(IDENT_UNDERSCORE_RE, ' ')
      .replace(/([\p{Ll}\p{N}])([\p{Lu}])/gu, '$1 $2')
      .replace(/([\p{Lu}]+)([\p{Lu}][\p{Ll}])/gu, '$1 $2');
  }
  return splitAsciiIdentifier(text);
}

const UNICODE_MARK_OR_JAMO_RE = /[\p{M}\u1160-\u11FF\uD7B0-\uD7FF]/u;
const UNICODE_LOWER_OR_NUM_RE = /[\p{Ll}\p{N}]/u;
const UNICODE_UPPER_RE = /\p{Lu}/u;
const UNICODE_LOWER_RE = /\p{Ll}/u;

function mapSpansToNfc(s, rawSpans) {
  const nfc = s.normalize('NFC');
  if (nfc === s) return { nfc, spans: rawSpans };
  const startMap = new Array(s.length);
  const endMap = new Array(s.length);
  let outLen = 0;
  let i = 0;
  while (i < s.length) {
    let j = i + ((s.codePointAt(i) ?? 0) > 0xffff ? 2 : 1);
    while (j < s.length) {
      const cp = s.codePointAt(j) ?? 0;
      const step = cp > 0xffff ? 2 : 1;
      const ch = s.slice(j, j + step);
      if (!UNICODE_MARK_OR_JAMO_RE.test(ch)) break;
      j += step;
    }
    const clusterNfcLen = s.slice(i, j).normalize('NFC').length;
    for (let k = i; k < j; k++) {
      startMap[k] = outLen;
      endMap[k] = outLen + clusterNfcLen;
    }
    outLen += clusterNfcLen;
    i = j;
  }
  const spans = [];
  for (const [lo, hi] of rawSpans) {
    if (lo < hi && lo >= 0 && hi <= s.length) {
      spans.push([startMap[lo], endMap[hi - 1]]);
    }
  }
  return { nfc, spans };
}

function mapAvoidSpansToNormalized(s, rawSpans) {
  if (!rawSpans || !rawSpans.length) return [];
  const isNonAscii = NON_ASCII_RE.test(s);
  const { nfc: base, spans: baseSpans } = isNonAscii ? mapSpansToNfc(s, rawSpans) : { nfc: s, spans: rawSpans };
  if (!baseSpans.length) return [];
  const posMap = new Array(base.length);
  let outLen = 0;
  if (isNonAscii) {
    let i = 0;
    let prevCh = '';
    while (i < base.length) {
      const cp = base.codePointAt(i) ?? 0;
      const step = cp > 0xffff ? 2 : 1;
      const ch = base.slice(i, i + step);
      if (i > 0 && UNICODE_UPPER_RE.test(ch)) {
        const nextIdx = i + step;
        const nextCh = nextIdx < base.length
          ? base.slice(nextIdx, nextIdx + ((base.codePointAt(nextIdx) ?? 0) > 0xffff ? 2 : 1))
          : '';
        if (UNICODE_LOWER_OR_NUM_RE.test(prevCh) || (UNICODE_UPPER_RE.test(prevCh) && UNICODE_LOWER_RE.test(nextCh))) {
          outLen++;
        }
      }
      for (let k = 0; k < step; k++) posMap[i + k] = outLen + k;
      outLen += step;
      prevCh = ch;
      i += step;
    }
  } else {
    for (let i = 0; i < base.length; i++) {
      const c = base.charCodeAt(i);
      if (i > 0 && c >= 65 && c <= 90 && asciiBreakBeforeUpper(base, i)) outLen++;
      posMap[i] = outLen;
      outLen++;
    }
  }
  const mapped = [];
  for (const [lo, hi] of baseSpans) {
    if (lo < hi && lo >= 0 && hi <= base.length) {
      mapped.push([posMap[lo], posMap[hi - 1] + 1]);
    }
  }
  return mapped;
}

function matchTextSingle(goal, s, extraBlocked = null, precomputedBlocked = null, isNonAscii = undefined) {
  let best = null;
  const nonAscii = isNonAscii !== undefined ? isNonAscii : NON_ASCII_RE.test(s);
  const baseBlocked = precomputedBlocked ? precomputedBlocked : avoidSpans(goal, s, nonAscii);
  let blocked = baseBlocked;
  if (extraBlocked && extraBlocked.length) {
    blocked = baseBlocked.length ? baseBlocked.concat(extraBlocked) : extraBlocked;
  }
  const hasAvoid = blocked.length > 0;
  const hasExtra = !!(goal.extraTerms && goal.extraTerms.length > 0);
  const consider = (score, term, at) => {
    if (hasAvoid && at != null && overlaps(blocked, at, term.length)) return;
    if (!best || score > best.score) best = { score, term };
  };

  const strongRaw = goal.strong;
  if (strongRaw && strongRaw.length) {
    const strongMeta = !nonAscii ? PRESET_TERMS_META.get(strongRaw) : null;
    const strongList = (strongMeta && strongMeta.len === strongRaw.length) ? strongMeta.ascii : strongRaw;
    for (let i = 0; i < strongList.length; i++) {
      const re = strongList[i];
      if (!hasAvoid) {
        const m = re.exec(s);
        if (m) {
          best = { score: 1, term: m[0] };
          if (!hasExtra) return best;
          break;
        }
      } else {
        for (const m of allMatches(re, s, 1)) {
          consider(1, m.text, m.at);
          if (best && best.score === 1) break;
        }
        if (best && best.score === 1) {
          if (!hasExtra) return best;
          break;
        }
      }
    }
  }

  if (!best) {
    const weakRaw = goal.weak;
    if (weakRaw && weakRaw.length) {
      const weakMeta = !nonAscii ? PRESET_TERMS_META.get(weakRaw) : null;
      const weakList = (weakMeta && weakMeta.len === weakRaw.length) ? weakMeta.ascii : weakRaw;
      for (let i = 0; i < weakList.length; i++) {
        const re = weakList[i];
        if (!hasAvoid) {
          const m = re.exec(s);
          if (m) {
            best = { score: 0.5, term: m[0] };
            break;
          }
        } else {
          for (const m of allMatches(re, s, 1)) {
            consider(0.5, m.text, m.at);
            if (best) break;
          }
          if (best) break;
        }
      }
    }
  }

  if (hasExtra) {
    const lower = s.toLowerCase();
    for (const term of goal.extraTerms) {
      for (const i of findExtraTermMatches(s, lower, term.word)) {
        consider(0.85 * term.weight, term.word, i);
      }
    }
  }
  return best;
}

const OBFUSCATED_TABLE_LITERAL = 'aAbBcCdDeFgG';
const OBFUSCATED_DOLLAR_RE = /\$[^\s$]{8,}\$/;
const SPECIAL_PUNCT_ANY_RE = /[{}~^`$|&]/;
const ASSET_OR_UI_PATH_RE = /\.(?:png|jpe?g|webp|gif|svg|dat|maanim|mamodel|plist|fnt|ttf|otf|wav|mp3|ogg|m4a|mp4|tsv|csv|prefab|shader)\b|\\(?:レイヤー|digit\b)|(?:win_dialog|win_number|win_percent|win_plus|number_data_|fukidashi|createUI|detailview::|pz_ui_|btn_eff_|all_num_|all_text_)/i;
const ASSET_OR_UI_PATH_ASCII_RE = /\.(?:png|jpe?g|webp|gif|svg|dat|maanim|mamodel|plist|fnt|ttf|otf|wav|mp3|ogg|m4a|mp4|tsv|csv|prefab|shader)\b|\\digit\b|(?:win_dialog|win_number|win_percent|win_plus|number_data_|fukidashi|createUI|detailview::|pz_ui_|btn_eff_|all_num_|all_text_)/i;
const DIALOGUE_PROSE_RE = /<[A-Za-z][^>]*>.*<\/[A-Za-z]+>|(?:ですよ|ますよ|ますね|ですか[？?]|ましたね|しましょう|ください[。！!]|んです[。！!])/;
const DIALOGUE_PROSE_ASCII_RE = /<[A-Za-z][^>]*>.*<\/[A-Za-z]+>/;

/**
 * Detect binary data misdecoded as UTF-16LE/UTF-8 (random multi-script soup within a single token,
 * unpaired surrogates, non-characters, or C1 controls) while preserving legitimate Japanese,
 * Chinese, Korean, multilingual UI lists, emoji surrogate pairs, and icon-font PUA UI strings.
 */
export function isGarbledBinaryString(text) {
  if (typeof text !== 'string' || text.length < 4) return false;
  if (!NON_ASCII_RE.test(text)) return false; // ASCII fast path
  let broken = 0;
  let nonAscii = 0;
  let tokScripts = 0;
  let tokPua = 0;
  let tokLen = 0;

  const isSep = (c) => (
    c <= 0x20 || c === 0x2d || c === 0x2f || c === 0x7c || c === 0x2c || c === 0x3b
    || c === 0x3a || c === 0x28 || c === 0x29 || c === 0x5b || c === 0x5d
    || c === 0x3000 || c === 0x3001 || c === 0x3002 || c === 0x30fb
    || c === 0xff0c || c === 0xff0f || c === 0xff5c
  );

  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (isSep(c)) {
      if (tokPua >= 3 && tokPua * 3 >= tokLen) return true;
      tokScripts = 0;
      tokPua = 0;
      tokLen = 0;
      continue;
    }
    tokLen++;
    if (c < 0x80) continue;
    nonAscii++;

    // Valid UTF-16 surrogate pair (e.g. emoji): advance past low surrogate cleanly
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i++;
        continue;
      }
      broken++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      broken++;
    } else if ((c >= 0x0080 && c <= 0x009f) || (c >= 0xfdd0 && c <= 0xfdef) || c >= 0xfffd) {
      broken++;
    } else if (c >= 0xe000 && c <= 0xf8ff) {
      tokPua++;
    } else if ((c >= 0x4e00 && c <= 0x9fff) || (c >= 0x3400 && c <= 0x4dbf)) {
      tokScripts |= 1; // CJK Unified
    } else if (c >= 0xac00 && c <= 0xd7af) {
      tokScripts |= 2; // Hangul
    } else if (c >= 0x0600 && c <= 0x07bf) {
      tokScripts |= 4; // Arabic / Syriac / Thaana
    } else if (c >= 0x0900 && c <= 0x0dff) {
      tokScripts |= 8; // Indic
    } else if (c >= 0x0400 && c <= 0x052f) {
      tokScripts |= 16; // Cyrillic
    } else if (c >= 0x0590 && c <= 0x05ff) {
      tokScripts |= 32; // Hebrew
    } else if ((c >= 0x0e00 && c <= 0x109f) || (c >= 0x1780 && c <= 0x17ff)) {
      tokScripts |= 64; // Thai / Lao / Tibetan / Myanmar / Khmer
    } else if ((c >= 0x1200 && c <= 0x16ff) || (c >= 0xa000 && c <= 0xabff)) {
      tokScripts |= 128; // Ethiopic / Cherokee / Yi / Javanese / etc.
    }

    if (broken >= 2 || (broken >= 1 && nonAscii >= 3)) return true;
    if (tokScripts) {
      let sc = 0;
      for (let m = tokScripts; m; m &= m - 1) sc++;
      if (sc >= 3) return true;
      if (sc >= 2 && tokPua >= 1) return true;
    }
  }
  if (tokPua >= 3 && tokPua * 3 >= tokLen) return true;
  return false;
}

const SHORT_NOISE_RE = /^([\/\\!"#$&'*,.;?@^`|~])[A-Za-z]{1,3}(?!\1)[\/\\!"#$&'*,;?@^`|~]$/;
const SCRAMBLED_RE = /^[0-9:-@A-Za-z]+$/;
const CODE_KEYWORD_RE = /\b(?:function|return|if|for|while)\b/;
const SYMBOL_ONLY_TEXT_RE = /^[\-_./\\%@#$*+0-9]+$/;
const JA_TEXT_RE = /[ぁ-んァ-ヶ一-龥]/;

function hasFourSpecialPunct(s) {
  let count = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (
      c === 123 || c === 125 || c === 126 || c === 94
      || c === 96 || c === 36 || c === 124 || c === 38
    ) {
      if (++count >= 4) return true;
    }
  }
  return false;
}

export function isExcludedText(text) {
  if (typeof text !== 'string') return true;
  const len = text.length;
  if (len < 2) return true;
  if (len >= 12 && text.indexOf(OBFUSCATED_TABLE_LITERAL) !== -1) return true;
  const hasSpecial = SPECIAL_PUNCT_ANY_RE.test(text);
  if (hasSpecial && len >= 10 && OBFUSCATED_DOLLAR_RE.test(text)) return true;
  if (len >= 4 && NON_ASCII_RE.test(text) && isGarbledBinaryString(text)) return true;
  if (hasSpecial && len >= 12 && hasFourSpecialPunct(text) && !CODE_KEYWORD_RE.test(text)) return true;
  // REG-SCRAMBLED-LABEL (tests/wasm-auto-rank.test.mjs): six kinds of : to @ and no
  // other sign, as in "<k?CC:;;C:ooo@A<<=pl>;=pAlkACm", is scrambled data, not a text.
  // REG-SHORT-NOISE (tests/goal-own-code.test.mjs): "/Cd!" is four bytes of data
  // between two different signs. Its Cd gave four functions as the cooldown.
  if (len <= 5 && SHORT_NOISE_RE.test(text)) return true;
  if (SCRAMBLED_RE.test(text) && new Set(text.match(/[:-@]/g)).size >= 6) return true;
  return false;
}

function textQualityMultiplier(s, isNonAscii = undefined) {
  let quality = 1;
  if (s.length > 160) quality -= 0.4;
  if (SYMBOL_ONLY_TEXT_RE.test(s)) quality -= 0.5;
  const nonAscii = isNonAscii !== undefined ? isNonAscii : NON_ASCII_RE.test(s);
  const isDialogue = nonAscii
    ? DIALOGUE_PROSE_RE.test(s)
    : (s.indexOf('<') !== -1 && DIALOGUE_PROSE_ASCII_RE.test(s));
  if (isDialogue) quality *= 0.25;
  else if (nonAscii ? ASSET_OR_UI_PATH_RE.test(s) : ASSET_OR_UI_PATH_ASCII_RE.test(s)) quality *= 0.35;
  else if (nonAscii && JA_TEXT_RE.test(s)) quality += 0.1;
  return Math.max(0.15, Math.min(1.1, quality));
}

export function matchText(goal, text, precomputed = null) {
  const lookup = lookupForAutoGoal(goal);
  if (lookup) return lookup.text(text);
  if (!goal || typeof text !== 'string') return null;
  // REG-RUST-V0-NAME: a mangled symbol is not a label. matchName reads its words.
  if (rustV0Callable(text)) return null;
  const nonAscii = (precomputed && precomputed.nonAscii !== undefined)
    ? precomputed.nonAscii
    : NON_ASCII_RE.test(text);
  const s = goal.literalLabel && nonAscii ? text.normalize('NFC') : text;
  if (goal.id === 'battle-money') {
    const subject = normalizeIdentifierBoundaries(s);
    const [accountRole, encounterRole] = BATTLE_FUNDS_CHECKS;
    if(accountRole.test(subject)&&!encounterRole.test(subject))return null;
  }
  if (precomputed) {
    if (precomputed.excluded) return null;
  } else if (isExcludedText(s)) {
    return null;
  }
  const rawBlocked = avoidSpans(goal, s, nonAscii);
  const rawBest = matchTextSingle(goal, s, null, rawBlocked, nonAscii);
  const hasExtra = !!(goal.extraTerms && goal.extraTerms.length > 0);
  let best;
  if (rawBest && rawBest.score === 1 && !hasExtra) {
    best = rawBest;
  } else {
    let norm;
    if (precomputed && !(goal.literalLabel && nonAscii)) {
      if (precomputed.norm === undefined) precomputed.norm = normalizeIdentifierBoundaries(s);
      norm = precomputed.norm;
    } else {
      norm = normalizeIdentifierBoundaries(s);
    }
    const normBest = norm !== s
      ? matchTextSingle(goal, norm, rawBlocked.length ? mapAvoidSpansToNormalized(s, rawBlocked) : null, null, nonAscii)
      : null;
    best = rawBest && normBest
      ? (normBest.score > rawBest.score ? normBest : rawBest)
      : (rawBest || normBest);
  }
  if (!best) return null;

  /*
   * 手がかりとしての「濃さ」を掛ける。
   * 人が読む文言ほど当たりやすく、記号だらけや極端に長いものは外れやすい。
   */
  let qualityMult;
  if (precomputed) {
    if (precomputed.quality === undefined) precomputed.quality = textQualityMultiplier(s, nonAscii);
    qualityMult = precomputed.quality;
  } else {
    qualityMult = textQualityMultiplier(s, nonAscii);
  }
  best.score *= qualityMult;
  return best;
}

function isAsciiAlnum(ch) {
  if (!ch) return false;
  const c = ch.charCodeAt(0);
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}
function isAsciiUpper(ch) {
  if (!ch) return false;
  const c = ch.charCodeAt(0);
  return c >= 65 && c <= 90;
}
function isAsciiLowerOrDigit(ch) {
  if (!ch) return false;
  const c = ch.charCodeAt(0);
  return (c >= 48 && c <= 57) || (c >= 97 && c <= 122);
}
function isTokenBoundaryStart(s, i) {
  if (i <= 0) return true;
  const prev = s[i - 1], cur = s[i];
  if (!isAsciiAlnum(prev)) return true;
  if (isAsciiLowerOrDigit(prev) && isAsciiUpper(cur)) return true;
  if (isAsciiUpper(prev) && isAsciiUpper(cur) && i + 1 < s.length && isAsciiLowerOrDigit(s[i + 1])) return true;
  return false;
}
function isTokenBoundaryEnd(s, end) {
  if (end >= s.length) return true;
  const prev = s[end - 1], next = s[end];
  if (!isAsciiAlnum(next)) return true;
  if (isAsciiLowerOrDigit(prev) && isAsciiUpper(next)) return true;
  if (isAsciiUpper(prev) && isAsciiUpper(next) && end + 1 < s.length && isAsciiLowerOrDigit(s[end + 1])) return true;
  return false;
}
function findExtraTermMatches(s, lower, word) {
  if (typeof word !== 'string' || !word.length) return [];
  const needle = word.toLowerCase();
  const asciiWord = /^[a-z0-9]+$/i.test(word);
  const requireEnd = asciiWord && word.length <= 4;
  const requireEndOrPlural = asciiWord && word.length === 5;
  const out = [];
  let pos = 0;
  while (pos <= lower.length - needle.length) {
    const i = lower.indexOf(needle, pos);
    if (i < 0) break;
    pos = i + 1;
    if (asciiWord) {
      if (!isTokenBoundaryStart(s, i)) continue;
      const end = i + needle.length;
      if (requireEnd && !isTokenBoundaryEnd(s, end)) continue;
      if (
        requireEndOrPlural
        && !isTokenBoundaryEnd(s, end)
        && !(lower[end] === 's' && isTokenBoundaryEnd(s, end + 1))
        && !(lower[end] === 'e' && lower[end + 1] === 's' && isTokenBoundaryEnd(s, end + 2))
      ) continue;
    }
    out.push(i);
    if (out.length >= 8) break;
  }
  return out;
}

const ACCESSOR_PREFIX_RE = /^(?:get|set|calc|calculate|compute|estimate|base|current|cur|total|effective|final|raw|actual|real|mod|modify|update|add|sub|subtract|inc|increment|dec|decrement|apply|consume|spend|earn|gain|take|give|grant|award|deduct|battle)\s+/;
const PREDICATE_HEAD_RE = /^(?:is|can|has|should|was)$/;
const UI_LOG_TEST_HEAD_RE = /^(?:format|render|draw|show|paint|print|log|dump|debug|trace|visit|serialize|deserialize|animate|layout)$/;
const NON_VALUE_ROLE_TOKEN_RE = /^(?:animation|animator|animate|panel|dialog|window|icon|tooltip|label|widget|controller|keyboard|visitor|hex|hexes|direction|projectile|climax|frame|swipe|cursor|click|log|logger|logging|logcat|configurator|hud|bar|gauge|button|sprite|shader|vertex|fragment|mesh|texture|material|uniform|viewport|framebuffer|swapchain|pipeline|raster|drawable|allocator|arena|freelist|slab|hashtable|rbtree|btree|audio|sound|test|tests|mock|debug|serializer|deserializer|serialization|layout)$/;
const MUTATOR_HEAD_RE = /^(?:set|add|sub|subtract|inc|increment|dec|decrement|apply|consume|spend|earn|gain|take|modify|mod|update|give|grant|award|deduct|change|reset|restore|refill|charge)$/;
const GETTER_HEAD_RE = /^(?:get|read|fetch|peek|query|current|cur)$/;
const DIAGNOSTIC_PREFIX_RE = /^(?:error|warning|warn|assert|assertion|fatal|debug|info|trace|undefined|invalid|failed|cannot|unable)\b/i;

/**
 * 関数シンボル（ObjC / Itanium C++ / 通常関数）から末尾のメソッド名（葉）を取り出す。
 * @returns {{ leaf: string, owner: string|null, isConst: boolean, isCtorOrDtor: boolean }}
 */
function skipItaniumTemplateArgs(body, start) {
  let i = start + 1;
  let depth = 1;
  while (i < body.length && depth > 0) {
    const ch = body[i];
    if (ch === 'E') {
      depth--;
      i++;
      continue;
    }
    if (ch === 'I' || ch === 'N' || ch === 'F' || ch === 'X' || ch === 'J' || ch === 'Z') {
      depth++;
      i++;
      continue;
    }
    if (ch === 'L') {
      if (/^[abchijlmstxyfde]/.test(body.slice(i + 1))) {
        const end = body.indexOf('E', i + 2);
        if (end < 0) return -1;
        i = end + 1;
        continue;
      }
      depth++;
      i++;
      continue;
    }
    if (ch === 'B') {
      const tm = /^(\d+)/.exec(body.slice(i + 1));
      if (tm) {
        const tlen = Number(tm[1]);
        const next = i + 1 + tm[1].length + tlen;
        if (tlen > 0 && next <= body.length) {
          i = next;
          continue;
        }
      }
      i++;
      continue;
    }
    if (ch === 'S') {
      const sm = /^S(?:[0-9A-Z]*_|[tabsoid])/.exec(body.slice(i));
      if (sm) {
        i += sm[0].length;
        continue;
      }
      i++;
      continue;
    }
    if (ch === 'T') {
      const tm = /^T[0-9A-Z]*_/.exec(body.slice(i));
      if (tm) {
        i += tm[0].length;
        continue;
      }
      i++;
      continue;
    }
    if (ch >= '1' && ch <= '9') {
      const dm = /^(\d+)/.exec(body.slice(i));
      const len = Number(dm[1]);
      const next = i + dm[1].length + len;
      if (len > 0 && next <= body.length) {
        i = next;
        continue;
      }
      i += dm[1].length;
      continue;
    }
    i++;
  }
  return depth === 0 ? i : -1;
}

export function extractCallableLeaf(name) {
  if (typeof name !== 'string' || !name) {
    return { leaf: '', owner: null, isConst: false, isCtorOrDtor: false, isStdGlue: false };
  }
  const objc = /^[-+]\[([^\s\]]+)\s+([^\]]+)\]$/.exec(name);
  if (objc) {
    return { leaf: objc[2].split(':')[0], owner: objc[1], isConst: false, isCtorOrDtor: false, isStdGlue: false };
  }
  const rust = rustV0Callable(name);
  if (rust) {
    return { leaf: rust.leaf, owner: rust.owner || null, isConst: false, isCtorOrDtor: false,
      isStdGlue: rust.root === 'core' || rust.root === 'alloc' || rust.root === 'std' };
  }
  const cxx = /^_?_Z(N?)(K?)(.*)$/.exec(name);
  if (cxx) {
    const nested = cxx[1] === 'N';
    let isConst = cxx[2] === 'K';
    const body = cxx[3];
    const isStdGlue = nested && /^[VKrRO]*St/.test(body);
    if (nested) {
      const parts = [];
      let i = 0;
      let isCtorOrDtor = false;
      while (i < body.length && body[i] !== 'E') {
        if (body[i] === 'K') { isConst = true; i++; continue; }
        if (body[i] === 'V' || body[i] === 'r' || body[i] === 'R' || body[i] === 'O' || body[i] === 'L') {
          i++;
          continue;
        }
        if (body[i] === 'B') {
          const tm = /^(\d+)/.exec(body.slice(i + 1));
          if (!tm) break;
          const tlen = Number(tm[1]);
          const next = i + 1 + tm[1].length + tlen;
          if (!(tlen > 0) || next > body.length) break;
          i = next;
          continue;
        }
        if (body[i] === 'I') {
          const next = skipItaniumTemplateArgs(body, i);
          if (next < 0) break;
          i = next;
          continue;
        }
        if ((body[i] === 'C' || body[i] === 'D') && /[0-5]/.test(body[i + 1] || '')) {
          isCtorOrDtor = true;
          i += 2;
          continue;
        }
        // Itanium copy/move assignment operator (aS) right after class name
        if (parts.length && body.slice(i, i + 2) === 'aS' && body[i + 2] === 'E') {
          isCtorOrDtor = true;
          i += 2;
          continue;
        }
        const dm = /^(\d+)/.exec(body.slice(i));
        if (!dm) break;
        const len = Number(dm[1]);
        i += dm[1].length;
        if (!(len > 0) || i + len > body.length) break;
        parts.push(body.slice(i, i + len));
        i += len;
      }
      if (parts.length) {
        return {
          leaf: parts[parts.length - 1],
          owner: parts.length >= 2 ? parts[parts.length - 2] : null,
          isConst,
          isCtorOrDtor,
          isStdGlue: isStdGlue || parts[0] === 'std',
        };
      }
    } else {
      const lm = /^L?(\d+)/.exec(body);
      if (lm) {
        const len = Number(lm[1]);
        const start = lm[0].length;
        if (len > 0 && start + len <= body.length) {
          return { leaf: body.slice(start, start + len), owner: null, isConst, isCtorOrDtor: false, isStdGlue: false };
        }
      }
    }
    if (isStdGlue) {
      return { leaf: '', owner: 'std', isConst, isCtorOrDtor: false, isStdGlue: true };
    }
  }
  return { leaf: name.replace(/^_+/, ''), owner: null, isConst: false, isCtorOrDtor: false, isStdGlue: false };
}

/**
 * 関数シンボル（ObjC / Itanium C++ / 通常関数）を検索・照合用の正規化文字列に開く。
 * 例: `__ZN6Player7addCoinEi` → `player add coin`
 */
export function normalizeCallableName(name) {
  if (typeof name !== 'string' || !name) return '';
  const info = extractCallableLeaf(name);
  const parts = [];
  if (info.owner) {
    const o = normalizeFieldName(info.owner.replace(/::+/g, ' '));
    if (o) parts.push(o);
  }
  if (info.leaf) {
    const l = normalizeFieldName(info.leaf.replace(/::+/g, ' '));
    if (l) parts.push(l);
  }
  return parts.join(' ').trim();
}

/**
 * 関数シンボルが値を書き換えるミューテータか const ゲッタかを判定する。
 * @returns {{ kind: 'mutator'|'const-getter'|'getter'|'other', isConst: boolean, leafLen: number }}
 */
export function symbolMutationKind(name) {
  if (typeof name !== 'string' || !name) {
    return { kind: 'other', isConst: false, leafLen: 0 };
  }
  const info = extractCallableLeaf(name);
  const leafNorm = normalizeFieldName(info.leaf);
  const firstTok = leafNorm ? leafNorm.split(' ')[0] : '';
  const leafLen = leafNorm ? leafNorm.length : name.length;
  if (!info.isConst && MUTATOR_HEAD_RE.test(firstTok)) {
    return { kind: 'mutator', isConst: false, leafLen };
  }
  if (info.isConst) {
    return { kind: 'const-getter', isConst: true, leafLen };
  }
  if (GETTER_HEAD_RE.test(firstTok)) {
    return { kind: 'getter', isConst: false, leafLen };
  }
  return { kind: 'other', isConst: false, leafLen };
}

/**
 * 関数シンボルの役割分類。
 * std:: グルー、コンストラクタ/デストラクタ、UI・描画・ログ・テスト・シリアライズ補助は
 * 非数値ゴールや自由入力ゴールでも 'non-value' として降格する。
 * @returns {'value'|'non-value'|'neutral'}
 */
export function numericSymbolRole(goal, name) {
  const lookup = lookupForAutoGoal(goal);
  if (lookup) return lookup.symbol(name);
  if (!goal || typeof name !== 'string' || !name) return 'neutral';
  const info = extractCallableLeaf(name);
  if (info.isStdGlue) return 'non-value';
  const isNumeric = !!(goal.expects && goal.expects.numeric);
  const leafNorm = normalizeFieldName(info.leaf);
  if (!leafNorm) return info.isCtorOrDtor ? 'non-value' : 'neutral';
  const leafTokens = leafNorm.split(' ');
  const ownerTokens = info.owner ? normalizeFieldName(info.owner).split(' ') : [];
  const askedTokens = new Set(normalizeFieldName(goal.text || '').split(' ').filter(Boolean));

  const isNonValueToken = (tok) => NON_VALUE_ROLE_TOKEN_RE.test(tok) && !askedTokens.has(tok);
  const isUiLogTestHead = (tok) => (
    UI_LOG_TEST_HEAD_RE.test(tok)
    && !askedTokens.has(tok)
    && !(goal.id === 'gacha' && tok === 'draw')
  );
  const isToFromJson = /\b(?:to|from) json\b/.test(leafNorm) && !askedTokens.has('json');

  if (isUiLogTestHead(leafTokens[0]) || isToFromJson) return 'non-value';
  if (isNumeric) {
    if (PREDICATE_HEAD_RE.test(leafTokens[0]) && !askedTokens.has(leafTokens[0])) return 'non-value';
    if (leafTokens.length >= 2 && /^(?:is|can|has|should)$/.test(leafTokens[1]) && !askedTokens.has(leafTokens[1])) {
      return 'non-value';
    }
  }

  let core = leafNorm;
  for (let i = 0; i < 3; i++) {
    const next = core.replace(ACCESSOR_PREFIX_RE, '');
    if (next === core) break;
    core = next;
  }
  const coreHit = core ? matchField(goal, core) : null;
  if (ownerTokens.some(isNonValueToken)) return 'non-value';
  const hasLeafNonValue = leafTokens.some(isNonValueToken);
  if (hasLeafNonValue && !(coreHit && coreHit.exact)) return 'non-value';
  if (info.isCtorOrDtor) return 'non-value';
  if (isNumeric && coreHit && (coreHit.exact || coreHit.score >= 0.7)) return 'value';
  return 'neutral';
}

/** 文字列がエラー・アサートログまたは純粋なコード識別子かどうか（汎用判定）。 */
const DIAG_MATH_SYM_RE = /[×÷]/;
const DIAG_INDEX_RE = /^[A-Za-z_][\w.]*\[[^\]]+\]$/;
const DIAG_IDENT_RE = /^[A-Za-z0-9_.:/$+-]+$/;

export function isDiagnosticString(text) {
  if (typeof text !== 'string' || !text) return false;
  const s = text.trim();
  if (!s) return false;
  if (DIAGNOSTIC_PREFIX_RE.test(s) && !DIAG_MATH_SYM_RE.test(s)) return true;
  if (DIAG_INDEX_RE.test(s)) return true;
  if (DIAG_IDENT_RE.test(s)) return true;
  return false;
}

/** 名前（シンボル・Objective-C / Itanium C++ メソッド）との当てはまり。 */
export function matchName(goal, name, precomputedNorm = undefined) {
  const lookup = lookupForAutoGoal(goal);
  if (lookup) return lookup.name(name);
  if (!goal || typeof name !== 'string') return null;
  const norm = precomputedNorm !== undefined ? precomputedNorm : normalizeCallableName(name);
  const mNorm = norm && norm !== name ? matchText(goal, norm) : null;
  const mRaw = matchText(goal, name);
  if (mNorm && mRaw) return mNorm.score >= mRaw.score ? mNorm : mRaw;
  return mNorm || mRaw;
}

/** カテゴリ一覧の重複（同じ goalId / 同じラベル）を排除する。 */
export function dedupeGoalCategories(goals = GOALS) {
  if (!Array.isArray(goals)) return [];
  const seenIds = new Set();
  const seenLabels = new Set();
  const out = [];
  for (const g of goals) {
    if (!g) continue;
    const id = g.id != null ? String(g.id) : '';
    const label = goalLabel(g).trim().toLowerCase();
    if (id && seenIds.has(id)) continue;
    if (label && seenLabels.has(label)) continue;
    if (id) seenIds.add(id);
    if (label) seenLabels.add(label);
    out.push(g);
  }
  return out;
}

/** 同じ関数先頭アドレスの重複候補を排除する（先頭＝高順位を残す）。 */
export function dedupeFunctionCandidates(candidates) {
  if (!Array.isArray(candidates)) return [];
  const seen = new Set();
  const out = [];
  for (const c of candidates) {
    if (!c) continue;
    const rawAddr = c.addr ?? c.address;
    if (rawAddr == null) {
      out.push(c);
      continue;
    }
    let key;
    try { key = (typeof rawAddr === 'bigint' ? rawAddr : BigInt(rawAddr)).toString(); }
    catch { key = String(rawAddr); }
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(c);
  }
  return out;
}

// The automatic engine receives the same rule definitions as manual search.
// Only dictionary data crosses this interface, including expression flags.
export const presetRankLexicon = {
  roles: ROLE_RULES,
  checks: [
    OBFUSCATED_DOLLAR_RE, CODE_KEYWORD_RE, SYMBOL_ONLY_TEXT_RE, DIALOGUE_PROSE_RE, ASSET_OR_UI_PATH_RE, JA_TEXT_RE,
    DIAGNOSTIC_PREFIX_RE, DIAG_MATH_SYM_RE, DIAG_INDEX_RE, DIAG_IDENT_RE,
    ACCESSOR_PREFIX_RE, PREDICATE_HEAD_RE, UI_LOG_TEST_HEAD_RE, NON_VALUE_ROLE_TOKEN_RE, MUTATOR_HEAD_RE,
  ],
};

const GRAPHICS_GOAL_IDS = new Set([
  'depth_state', 'bone_coords', 'visibility_occlusion', 'view_proj_matrix', 'aim_assist',
]);
const GRAPHICS_SCOPE_RE = /\b(?:camera|3d|matrix|projection|viewproj|fov|viewport|depth|visibility|bone|skeleton|mesh|texture|shader|pipeline|render(?:ing)?|graphics|metal|vulkan|opengl|draw)\b|描画|カメラ|行列|投影|ボーン|シェーダー/;
const RUNTIME_SCOPE_RE = /\b(?:stdlib|libc|malloc|alloc(?:ator)?|runtime|library)\b|ライブラリ|アロケータ|ランタイム/i;

export function isGraphicsGoal(text, goalId = null) {
  if (typeof goalId === 'string' && GRAPHICS_GOAL_IDS.has(goalId)) return true;
  if (typeof text !== 'string' || !text) return false;
  return GRAPHICS_SCOPE_RE.test(normalizeIdentifierBoundaries(text).toLowerCase());
}

export function isRuntimeGoal(text, goalId = null) {
  if (typeof text !== 'string' || !text) return false;
  return RUNTIME_SCOPE_RE.test(text);
}
