/*
 * 証拠の合成 — 「たぶんこれ」を「これです」に変えるための層。
 *
 * これまでの点数付け（rank.js）は、証拠に点を付けて足していた。読みやすいが、
 * 「87 点」が何の 87 なのかは説明できない。候補が 3 個のときの 87 点と、
 * 候補が 2 万個のときの 87 点はまったく意味が違うのに、同じ数字になってしまう。
 * だから「87% です」と出しても、当たっているのかどうか誰にも分からなかった。
 *
 * ここはそこを根本から直す。点ではなく **尤度比** を持たせる。
 *
 *     重み ＝ その証拠が候補をどれだけ強めるか
 *
 * 「クラス表に _hp と書いてある」は、本物の HP ならほぼ必ず観測されるが、
 * 無関係な 2 万個の値ではまず観測されない。だから尤度比は大きい（×18 くらい）。
 * 「4 バイトの整数である」は本物でも偽物でもよくあるので、小さい（×2 くらい）。
 * 「オブジェクト型なのに数を数える目的だ」は本物ではまず起きないので、1 未満（×0.06）。
 *
 * 出発点（事前オッズ）は **候補の数** から決める。候補が 2 万個あれば 1/20000 から始める。
 * 現在の重みは手設定で未校正なので、最後の値は「確信度スコア」であり、
 * 頻度としての確率ではない。hold-out corpusで校正曲線を渡した場合だけ確率と呼べる。
 *
 *     名前が一致しただけ                     …  0.005% → 0.1%   （まだ何も言えない）
 *     名前 ＋ 型 ＋ クラスの担当が合う         …  0.1%   → 12%    （候補どまり）
 *     ＋ アクセサを逆アセンブルして位置を確認   …  12%    → 99.9%  （確定と言える）
 *
 * という、人の感覚に合う数字になる。しかも「×18」「×45」という掛け算の内訳を
 * そのまま画面に出せるので、なぜ確定なのかを 1 つずつ確かめられる。
 *
 * このファイルの絶対のきまり:
 *
 *   1. 同じ種類の証拠を並べても確定にはならない（相関の割引を必ず掛ける）。
 *      名前が 3 通りの書き方で一致しても、それは 1 つの手がかりでしかない。
 *   2. 「確定」を名乗れるのは、**独立した証拠群 (group) が 3 つ以上**あり、かつ
 *      そのうち 1 つが **実際に逆アセンブルして確かめた証拠**であるときだけ。
 *      数えるのは系統 (family) ではなく出どころ (group)。名前・プロパティ名・
 *      クラスの担当は系統としては 3 つでも、出どころはクラス表 1 つしかない。
 *   3. 2 位との差（マージン）を必ず見る。1 位が 99% でも、2 位も 99% なら確定ではない。
 *
 * 日本語は作らない。コードと数字だけを返す（文にするのは narrate.js）。
 */

/* ── 証拠の系統 ──────────────────────────────────────────────
   同じ系統の証拠は互いに相関しているとみなし、合算に上限を設ける。
   系統は **合算の割引と上限にだけ** 使う。確定の独立性判定には使わない
   （そちらは下の GROUP。系統は細かすぎて、独立の単位にならない）。 */

export const FAMILY = {
  NAME: 'name',          // 名前（ivar 名・プロパティ名・アクセサ名・クラス名）
  TYPE: 'type',          // 型（何バイトの何か）
  CONTEXT: 'context',    // まわり（クラスの担当・兄弟の値・参照している文字列）
  USAGE: 'usage',        // 使われ方（読み書きの回数・読んで計算して書き戻す形）
  VERIFIED: 'verified',  // 逆アセンブルして確かめたもの
  STRUCT: 'struct',      // 構造（オフセット・大きさの整合）
  NAMING: 'naming',      // 開発者が書いた文言による、排他的な名指し
};

/* ── 独立した証拠群 ─────────────────────────────────────────
 *
 * 系統（family）はまだ細かい。
 *
 *     field 名 = hp / getter 名 = hp / setter 名 = setHp
 *
 * これは 3 件に見えて、出どころは Objective-C のメタデータ 1 つ。
 * 相関した証拠を独立した証拠として数えると、必ず過信する。
 * 「独立した系統が 3 つ」を系統で数えていたころ、名前が 3 通りに一致した
 * だけで条件を満たしてしまっていた。
 *
 * ここでは系統をさらに**出どころ**でまとめる。確定の条件は、
 * 証拠の数でも系統の数でもなく、この群の数で見るのが正しい。
 *
 * NAMING（開発者が書いた文言）は文字列セクションという別の出どころなので、
 * メタデータとは独立と見なす。クラス表の無い C++ のゲームで確定に届く
 * 唯一の道がここなので、まとめてしまってはいけない。
 */
export const GROUP = {
  METADATA: 'metadata',       // クラス表・シンボル・セレクタ
  STRUCTURAL: 'structural',   // 型・大きさ・オフセットの整合
  DATAFLOW: 'dataflow',       // 読み書きの形・値の流れ・逆アセンブルでの裏取り
  CONTROLFLOW: 'controlflow', // 分岐・ループの形
  RUNTIME: 'runtime',         // 実際に動かして確かめた
  SEMANTIC: 'semantic',       // 開発者が書いた文言・復元した計算式
  EXTERNAL: 'external',       // AI や外部の知識
};

const FAMILY_GROUP = {
  [FAMILY.NAME]: GROUP.METADATA,
  [FAMILY.CONTEXT]: GROUP.METADATA,
  [FAMILY.TYPE]: GROUP.STRUCTURAL,
  [FAMILY.STRUCT]: GROUP.STRUCTURAL,
  [FAMILY.USAGE]: GROUP.DATAFLOW,
  [FAMILY.VERIFIED]: GROUP.DATAFLOW,
  [FAMILY.NAMING]: GROUP.SEMANTIC,
};

/* 系統に無い出どころは、証拠コードから直接振り分ける。 */
const CODE_GROUP = [
  [/^runtime-|^emul|^sandbox-/, GROUP.RUNTIME],
  [/^cfg-|^control-|^branch-|^loop-/, GROUP.CONTROLFLOW],
  [/^ai-|^gemini-|^plugin-/, GROUP.EXTERNAL],
  [/formula|comprehend|purpose/, GROUP.SEMANTIC],
  [/^role-(?:verb-selector|topic-agree)$/, GROUP.METADATA],
];

/** その証拠はどの出どころから来ているか。 */
export function groupOf(item) {
  if (!item) return GROUP.METADATA;
  const code = typeof item === 'string' ? item : (item.code || '');
  for (const [re, g] of CODE_GROUP) if (re.test(code)) return g;
  const family = typeof item === 'string' ? (Object.hasOwn(EVIDENCE, code) ? EVIDENCE[code].family : undefined) : item.family;
  return Object.hasOwn(FAMILY_GROUP, family) ? FAMILY_GROUP[family] : GROUP.METADATA;
}

/**
 * その融合結果には、独立した出どころがいくつあるか。
 *
 * 決着（decide）はこの数だけを見る。系統（family）の数では見ない。
 * 系統で数えると、
 *
 *     NAME + CONTEXT + VERIFIED  → 系統 3 つ
 *
 * が条件を満たしてしまうが、出どころは metadata + metadata + dataflow の
 * 2 つしかない。クラス表に書いてある名前と、同じクラス表から読んだ担当分野は、
 * 互いに独立した観測ではない。片方が間違っていればもう片方も一緒に間違う。
 *
 * 古い（あるいは外から渡された）融合結果に群が入っていないときは、
 * 証拠から数え直す。それも無理なら 0 を返す ＝ 確定を名乗らせない。
 * 分からないときに緩いほうへ倒さない。
 */
const CANONICAL_GROUPS = new Set(Object.values(GROUP));

export function independentGroupCount(fusion) {
  if (!fusion) return 0;
  if (Array.isArray(fusion.items)) {
    const netByGroup = new Map();
    for (const it of fusion.items) {
      if (!it || typeof it.applied !== 'number' || !Number.isFinite(it.applied) || it.applied === 0) continue;
      const g = canonicalRegisteredGroup(it.code);
      if (!g) continue;
      netByGroup.set(g, (netByGroup.get(g) || 0) + it.applied);
    }
    let count = 0;
    for (const sum of netByGroup.values()) {
      if (sum > 0) count++;
    }
    return count;
  }
  if (Array.isArray(fusion.groups)) {
    const distinct = new Set();
    for (const g of fusion.groups) {
      if (typeof g !== 'string' || !CANONICAL_GROUPS.has(g)) return 0;
      distinct.add(g);
    }
    if (fusion.independentGroups !== undefined) {
      if (!Number.isSafeInteger(fusion.independentGroups) || fusion.independentGroups < 0) return 0;
      if (fusion.independentGroups !== distinct.size) return 0;
    }
    return distinct.size;
  }
  if (Number.isSafeInteger(fusion.independentGroups) && fusion.independentGroups >= 0) {
    return fusion.independentGroups;
  }
  return 0;
}

/* 1 つの系統だけで到達できる尤度比の上限。
   role-accessor-metadata (70) / role-accessor-match (80) / role-verb-selector (80)
   の単一証拠を切り捨てない水準としつつ、名前＋サイズのみの未検証候補が
   単独で likely (p >= 0.85) へ跳ねない範囲（NAME <= 120）に抑える。 */
const FAMILY_CAP = {
  [FAMILY.NAME]: 120,
  [FAMILY.TYPE]: 6,
  [FAMILY.CONTEXT]: 25,
  [FAMILY.USAGE]: 80,
  [FAMILY.STRUCT]: 12,
  [FAMILY.VERIFIED]: 4000,   // 実測だけは強い。ただし後述のとおり単独では確定にしない
  /*
   * 排他的な名指しだけ、上限を関数の総数より上に置いてある。
   *
   * 「17MB のうち、この文字列を参照している関数はこの 1 個だけ」は、
   * 事前オッズ（10 万分の 1）を打ち消すのと同じ大きさの観測なので、
   * ここを 25 倍などで頭打ちにすると、どれだけ材料があっても確定に届かない。
   * 実際、この上限のせいで「攻撃力の計算式を日本語で書いた文字列を 4 本、
   * この関数だけが参照している」という材料が 0.09% に潰れていた。
   *
   * 単独で確定させない歯止めは、上限ではなく decide() 側にある
   * （独立した証拠群が 3 つ以上・逆アセンブルでの裏取り・2 位との差 20 倍）。
   */
  [FAMILY.NAMING]: 1e9,
};

function deepFreeze(value, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  for (const key of Reflect.ownKeys(value)) deepFreeze(value[key], seen);
  return Object.freeze(value);
}

/* ── 証拠の表 ────────────────────────────────────────────────
 *
 *   lr     … 尤度比。1 より大きければ「本物らしい」、小さければ「本物らしくない」。
 *   family … 系統
 *   kind   … 'verified'（逆アセンブルで確かめた） / 'fact'（バイナリから直接読めた） /
 *            'inference'（そこから組み立てた解釈）
 *   id     … **その目的に結びつける証拠**かどうか（後述）。
 *
 * ここでいちばん大事なのが `id` の印。
 *
 * 「この位置は 4 バイトの整数で、バトルのクラスにあって、読んで計算して
 * 書き戻されている」——これは全部、逆アセンブルで確かめられる立派な事実だが、
 * **それが HP なのか防御力なのかスタミナなのかは何も言っていない**。
 * バトルのクラスにある数値は、どれもこの条件を満たしてしまう。
 *
 * この区別を持たないと、「防御力を探したら HP が確定で出てくる」という、
 * いちばんやってはいけない間違いが起きる（実際に起きた）。
 * だから目的に結びつける証拠（名前・目的の文言・目的の語を含むメソッド名）と、
 * それを裏打ちするだけの証拠（型・大きさ・読み書きの形）を分けて扱う。
 *
 *   - 結びつける証拠が 1 つも無ければ、確定は名乗らせない。
 *   - 結びつける証拠が弱ければ、裏打ちの証拠の効きも一緒に弱める
 *     （裏打ちは、結びつきがあって初めて意味を持つため）。
 *
 * 数字はここに集めてある。画面に出るのはこの数字そのもの。
 */
export const EVIDENCE = deepFreeze({
  /* 値（フィールド）を特定するための証拠 */
  /* 打ち込まれた名前が、そのまま変数の名前だった。名前で探した人への直球の答え。 */
  'field-name-asked':   { lr: 400,  family: FAMILY.NAME,     kind: 'fact', id: true },
  'field-name-exact-spelling':   { lr: 400,  family: FAMILY.NAME,     kind: 'fact', id: true },
  'field-name-exact-normalized': { lr: 160,  family: FAMILY.NAME,     kind: 'fact', id: true },
  'field-name-contains':{ lr: 58,   family: FAMILY.NAME,     kind: 'fact', id: true },
  'field-name-words': { lr: 45, family: FAMILY.NAME, kind: 'fact', id: true },
  'field-name-exact':   { lr: 55,   family: FAMILY.NAME,     kind: 'fact', id: true },
  'field-name-strong':  { lr: 16,   family: FAMILY.NAME,     kind: 'fact', id: true },
  'field-name-weak':    { lr: 3,    family: FAMILY.NAME,     kind: 'fact', id: true },
  'property-name':      { lr: 10,   family: FAMILY.NAME,     kind: 'fact', id: true },
  'accessor-name':      { lr: 8,    family: FAMILY.NAME,     kind: 'fact' },
  'class-name':         { lr: 3.5,  family: FAMILY.CONTEXT,  kind: 'fact', id: true },
  // 担当が「バトル」なのは HP も攻撃力も防御力も同じ。目的 1 つには結びつかない。
  'class-category':     { lr: 3,    family: FAMILY.CONTEXT,  kind: 'inference' },
  'sibling-fields':     { lr: 2.6,  family: FAMILY.CONTEXT,  kind: 'inference' },
  'class-string':       { lr: 2.4,  family: FAMILY.CONTEXT,  kind: 'fact', id: true },
  'selector-match':     { lr: 3,    family: FAMILY.CONTEXT,  kind: 'fact', id: true },
  /*
   * 組み込んだ SDK のクラスだった。
   *
   * ゲーム本体が C++ で書かれていると、名前が残っているのは広告 SDK だけになる。
   * そこで名前だけを見ると「LevelPlay の報酬の数」が「所持金」として満点で当たる。
   * 名前の一致（×55）を打ち消せる強さが要るので、ここはかなり小さくしてある。
   */
  'third-party-class':  { lr: 0.01, family: FAMILY.CONTEXT,  kind: 'fact' },
  /*
   * 名前までは分からないが、まとまり方がライブラリのもの
   * （同じ 2〜4 文字の大文字で始まるクラスが 10 個以上ある）。
   * 裏が取れていないぶん、打ち消す力は弱くしてある。
   */
  'library-prefix-class': { lr: 0.12, family: FAMILY.CONTEXT, kind: 'inference' },

  'type-numeric':       { lr: 2.2,  family: FAMILY.TYPE,     kind: 'fact' },
  'type-declared':      { lr: 3,    family: FAMILY.TYPE,     kind: 'fact' },
  'type-conflict':      { lr: 0.06, family: FAMILY.TYPE,     kind: 'fact' },
  'size-fits':          { lr: 1.6,  family: FAMILY.STRUCT,   kind: 'fact' },
  'storage-consistent': { lr: 1.6,  family: FAMILY.STRUCT,   kind: 'fact' },

  'rmw-observed':       { lr: 6,    family: FAMILY.USAGE,    kind: 'fact' },
  'compare-observed':   { lr: 2.4,  family: FAMILY.USAGE,    kind: 'fact' },
  'written-in-class':   { lr: 3.2,  family: FAMILY.USAGE,    kind: 'fact' },
  'usage-balanced':     { lr: 1.9,  family: FAMILY.USAGE,    kind: 'fact' },
  'usage-none':         { lr: 0.3,  family: FAMILY.USAGE,    kind: 'fact' },

  /*
   * 逆アセンブルして実際に確かめたもの。
   * これは「表に書いてある名前と位置の対応が本当か」を確かめる証拠であって、
   * 「その値がこの目的のものか」を確かめる証拠ではない。だから id は付けない。
   */
  'getter-verified':    { lr: 40,   family: FAMILY.VERIFIED, kind: 'verified' },
  'setter-verified':    { lr: 40,   family: FAMILY.VERIFIED, kind: 'verified' },
  'access-verified':    { lr: 12,   family: FAMILY.VERIFIED, kind: 'verified' },
  'access-proven':      { lr: 40,   family: FAMILY.VERIFIED, kind: 'verified' },
  'rmw-verified':       { lr: 20,   family: FAMILY.VERIFIED, kind: 'verified' },
  'guard-verified':     { lr: 9,    family: FAMILY.VERIFIED, kind: 'verified' },

  /* クラス表のないバイナリで、名前のない「場所」を特定するための証拠 */
  'loc-rmw':            { lr: 9,    family: FAMILY.VERIFIED, kind: 'verified' },
  'loc-guard':          { lr: 4,    family: FAMILY.VERIFIED, kind: 'verified' },
  // 名前が無いときに、目的へ結びつけられる唯一の糸がこれ
  'loc-in-goal-fn':     { lr: 7,    family: FAMILY.CONTEXT,  kind: 'fact', id: true },
  'loc-shared':         { lr: 3.2,  family: FAMILY.USAGE,    kind: 'fact' },

  /* ── ふるまいから値を名指しする証拠（shapes.js） ─────────────
   *
   * 名前も文字列も 1 つも残っていないアプリ（C++ のゲームがこれ）で、
   * 唯一その値を **目的に結びつけられる** 手がかり。だから id を付ける。
   *
   * 「4 バイトの整数で、読んで計算して書き戻している」は何の値かを言っていないが、
   * 「他のオブジェクトの、0 で止められる値を減らすための量として使われている」は
   * 攻撃力そのものの定義になっている。名前が無くても、これは名指しになる。
   */
  'loc-damage-source':  { lr: 8,    family: FAMILY.USAGE,    kind: 'fact', id: true },
  'loc-resource-drain': { lr: 7,    family: FAMILY.USAGE,    kind: 'fact', id: true },
  'loc-self-resource':  { lr: 5,    family: FAMILY.USAGE,    kind: 'fact', id: true },
  /*
   * 同じ位置が「減らされる側」とも「減らす量の側」とも読める。
   *
   * 体力と攻撃力を同じ場所だと言ってしまう壊れ方が、ここで止まる。
   * 決めきれないことは弱点なので、点を下げる形で必ず持ち回る。
   */
  'loc-role-conflict':  { lr: 0.2,  family: FAMILY.USAGE,    kind: 'inference' },
  /*
   * ── 形の候補を、命令まで降りて裏取りした証拠（purpose.js） ──
   *
   * ここまでのふるまいの証拠は、セクションを 1 回舐めただけの統計でしかない
   * （分岐をまたいだ時点で追跡をやめているので、取りこぼしも取り違えもある）。
   * そこで上位の候補だけ、その場所を触っている関数を実際に逆アセンブルして、
   *
   *   「0x1002f4aa0 で、別のオブジェクトの +0xa18 を掛けた値ぶん、
   *     この +0x74 を減らして、同じ場所へ書き戻している」
   *
   * まで確かめる。統計と、名指しできる 1 命令は、まったく別の強さを持つ。
   */
  'loc-drain-verified': { lr: 30,   family: FAMILY.VERIFIED, kind: 'verified', id: true },
  'loc-amount-verified':{ lr: 24,   family: FAMILY.VERIFIED, kind: 'verified', id: true },
  'loc-clamp-verified': { lr: 6,    family: FAMILY.VERIFIED, kind: 'verified' },
  // 形からは出たが、命令まで降りたら、その場所を触る関数が 1 つも確かめられなかった
  'loc-unverified':     { lr: 0.25, family: FAMILY.VERIFIED, kind: 'inference' },
  /*
   * 上限が「もう 1 つの値」で決まっている（`csel w8, w8, w9` の w9 が [x19, #0x34]）。
   * 体力・スタミナ・ゲージは必ずこの組を持ち、所持金やスコアは持たない。
   * 名前が 1 文字も残っていないアプリで、体力を所持金から分ける決め手になる。
   */
  'loc-capped-by-field': { lr: 14,  family: FAMILY.VERIFIED, kind: 'verified', id: true },
  /*
   * どこを見ても 1 ずつしか動いていない。それは数える物（残り回数・添字・
   * フレーム数）であって、プレイヤーが増やしたい値ではない。
   */
  'loc-counter-verified': { lr: 0.2, family: FAMILY.VERIFIED, kind: 'verified' },
  // C++ の容器の頭（要素数・参照カウンタ・文字列の長さ）に見える
  'loc-container-head': { lr: 0.08, family: FAMILY.STRUCT,   kind: 'inference' },
  'loc-size':           { lr: 1.7,  family: FAMILY.STRUCT,   kind: 'fact' },
  'loc-not-stack':      { lr: 2.2,  family: FAMILY.STRUCT,   kind: 'fact' },
  'loc-arith':          { lr: 2.6,  family: FAMILY.USAGE,    kind: 'fact' },

  /* 処理（関数）を特定するための証拠 */
  'fn-name-exact':      { lr: 30,   family: FAMILY.NAME,     kind: 'fact', id: true },
  'fn-name-match':      { lr: 9,    family: FAMILY.NAME,     kind: 'fact', id: true },
  'fn-selector':        { lr: 7,    family: FAMILY.NAME,     kind: 'fact', id: true },
  'fn-string-ref':      { lr: 6,    family: FAMILY.CONTEXT,  kind: 'fact', id: true },
  /*
   * 目的の言葉を含む文言を、このバイナリの中でこの関数「だけ」が参照している。
   * 尤度比は表に書かず、測った排他性から作って渡す（exclusiveLR）。
   * 「10 万個のうち 1 個」と「10 万個のうち 40 個」を同じ点にはできないため。
   */
  'fn-string-exclusive': { lr: 6,   family: FAMILY.NAMING,   kind: 'fact', id: true },
  /*
   * その文言が書いている計算式の数字が、この関数の命令の中に即値として実在する。
   *
   * 「基ダ×(100+%d+[コンボ:%d])÷100」を参照している関数の中に、即値 100 が 12 個ある。
   * 文言は開発者の主張、即値は命令の事実で、出どころが違う。この 2 つが一致したとき、
   * 「ここがその計算をしている」は逆アセンブルで確かめた話になる。
   * クラス表の無いアプリ（ゲーム本体が C++）で、裏取りの手段はこれしかない。
   */
  'fn-formula-verified': { lr: 20,  family: FAMILY.VERIFIED, kind: 'verified', id: true },
  'fn-formula-imm-match': { lr: 2.2, family: FAMILY.USAGE,   kind: 'inference', id: false },
  // すでに特定できている値を触っている＝目的に結びついている
  'fn-touches-field':   { lr: 14,   family: FAMILY.VERIFIED, kind: 'verified', id: true },
  'fn-writes-field':    { lr: 26,   family: FAMILY.VERIFIED, kind: 'verified', id: true },
  'fn-store-observed':  { lr: 1.9,  family: FAMILY.USAGE,    kind: 'fact' },
  'fn-field-rmw':       { lr: 2.8,  family: FAMILY.USAGE,    kind: 'fact' },
  'fn-field-rmw-clamped': { lr: 3.8, family: FAMILY.USAGE,   kind: 'fact' },
  'fn-crypto-bitwise':    { lr: 3.2, family: FAMILY.USAGE,   kind: 'fact' },
  'fn-crypto-hw-insn':    { lr: 6.5, family: FAMILY.USAGE,   kind: 'fact' },
  'fn-crypto-const':      { lr: 5.5, family: FAMILY.USAGE,   kind: 'fact', id: true },
  /*
   * 目的の名前で保存・送信される値を、この関数が書き換えている（state_key_scan.cpp）。
   * 名前と場所の対応は命令の並びからの推定なので、これ単独では名指しにしない
   * （推論に id を付けない規則。tests/wo3-stage-b-contracts.test.mjs）。
   */
  'fn-state-key':         { lr: 6,   family: FAMILY.NAMING,  kind: 'inference' },
  // 画面や保存処理でその名前の隣にある項目を、この関数が書き換えている（member_scan.cpp）
  'fn-field-label':       { lr: 4,   family: FAMILY.NAMING,  kind: 'inference' },
  // 引数の量だけ値を増減する形。何の値かは言っていない（member_scan.cpp の shape）
  'fn-value-form':        { lr: 1.6, family: FAMILY.USAGE,   kind: 'inference' },
  // 残り時間を減らす形。どの時間かは言っていないので名指しにはならない
  'fn-countdown':         { lr: 8,   family: FAMILY.USAGE,   kind: 'inference' },
  'fn-shape-site':        { lr: 5.5, family: FAMILY.USAGE,   kind: 'fact', id: true },
  'fn-owner-class':     { lr: 3.4,  family: FAMILY.CONTEXT,  kind: 'fact', id: true },
  'fn-numeric':         { lr: 2.2,  family: FAMILY.USAGE,    kind: 'fact' },
  'fn-called-often':    { lr: 1.7,  family: FAMILY.USAGE,    kind: 'fact' },
  'fn-too-large':       { lr: 0.45, family: FAMILY.USAGE,    kind: 'inference' },
  'fn-caller-match':    { lr: 2.6,  family: FAMILY.CONTEXT,  kind: 'inference', id: false },
  'fn-callee-match':    { lr: 2.8,  family: FAMILY.CONTEXT,  kind: 'inference', id: false },
  'fn-callee-candidate':{ lr: 1.85, family: FAMILY.CONTEXT,  kind: 'inference', id: false },
  'fn-va-locality-core': { lr: 2.2, family: FAMILY.CONTEXT,  kind: 'inference', id: false },

  /* ── 関数の「役割」を名指しするための証拠（role.js） ──────
   *
   * ここで決めたいのは値ではなく **処理の名前** —
   * 「sub_100A3C0 は、アイテムの所持数を 1 増やす処理である」。
   * 主張が 2 つに分かれるので、証拠も 2 系統に分けてある。
   *
   *   どう加工するか（動詞）… 命令の形そのもの。逆アセンブルで確かめられる。
   *   何の話か（対象）      … 名前・文言。人が付けたものだけが手がかり。
   *
   * 動詞の証拠は、どれだけ強くても「何の値か」を何ひとつ言っていない。
   * だから id を付けるのは対象側だけ。ここを混ぜると
   * 「+1 している処理はぜんぶアイテム獲得」になってしまう。
   */
  'role-verb-rmw':      { lr: 14,   family: FAMILY.VERIFIED, kind: 'verified' },
  'role-verb-imm':      { lr: 5,    family: FAMILY.VERIFIED, kind: 'verified' },
  'role-verb-api':      { lr: 6,    family: FAMILY.CONTEXT,  kind: 'fact' },
  'role-verb-shape':    { lr: 2.4,  family: FAMILY.USAGE,    kind: 'fact' },
  /* 読んで返すだけ／入れるだけ。命令が 1 本しかないぶん、増減の連鎖と同じくらい確か。 */
  'role-verb-accessor': { lr: 12,   family: FAMILY.VERIFIED, kind: 'verified' },
  /* Objective-C runtime metadata itself declares `foo` / `setFoo:` as an
     accessor for an existing ivar/property. This is a naming/ABI fact, not an
     instruction-level verification, so keep it out of VERIFIED family. */
  'role-verb-selector': { lr: 80, family: FAMILY.USAGE, kind: 'fact' },
  'role-accessor-metadata': { lr: 70, family: FAMILY.NAME, kind: 'fact', id: true },
  /*
   * Objective-C の selector (`foo` / `setFoo:`) が宣言する名前と、実命令で
   * read/write した self の ivar 名が一致した。名前と場所が同じ runtime metadata
   * 系統なので独立証拠を水増しせず、NAME 1 family としてだけ数える。
   */
  'role-accessor-match': { lr: 80,  family: FAMILY.NAME,     kind: 'fact', id: true },
  'role-verb-none':     { lr: 0.4,  family: FAMILY.USAGE,    kind: 'inference' },

  /*
   * ── 復元した計算式による名指し（comprehend.js） ────────────────
   *
   * ここがクラス表の無いアプリでの決め手になる。
   *
   *   開発者の主張 … 「めっぽう強い:%d 基ダ×(1500+[宝:%d])÷1000×(100+[コンボ:%d])÷100」
   *   命令の事実   … result = result * (x + 1500) / 1000 * (y + 100) / 100
   *
   * 出どころがまったく違う 2 つが、8 種類の数まで一致する。
   * 名前も型もクラスも無いところで、これ以上の裏取りは静的解析には無い。
   *
   * 「関数のどこかに即値 100 がある」とはまるで別物であることに注意。
   * こちらは魔法数の割り算まで戻したうえで、**その数で割っている式が実在する**
   * ことを言っている。比較に使われているだけの 100 では、絶対に立たない。
   */
  'role-formula-verified': { lr: 260, family: FAMILY.VERIFIED, kind: 'verified', id: true },
  /*
   * 1 本の値を何度も作り変えて、最後に使っている。
   * 「何をしているか」の形は言えるが、「何の値か」は言っていないので id は付けない。
   */
  'role-chain-verified': { lr: 16,  family: FAMILY.VERIFIED, kind: 'verified' },
  /* その工程の直前で、開発者が書いた文言を組み立てている。 */
  'role-step-labelled': { lr: 7,    family: FAMILY.NAMING,   kind: 'fact', id: true },

  'role-subject-field': { lr: 22,   family: FAMILY.NAME,     kind: 'fact', id: true },
  'role-subject-prop':  { lr: 8,    family: FAMILY.NAME,     kind: 'fact', id: true },
  'role-subject-unnamed': { lr: 0.5, family: FAMILY.NAME,    kind: 'inference' },

  'role-topic-name':    { lr: 18,   family: FAMILY.NAME,     kind: 'fact', id: true },
  'role-topic-selector':{ lr: 9,    family: FAMILY.NAME,     kind: 'fact', id: true },
  'role-topic-string':  { lr: 6,    family: FAMILY.NAMING,   kind: 'fact', id: true },
  'role-topic-class':   { lr: 4,    family: FAMILY.CONTEXT,  kind: 'fact', id: true },
  'role-topic-callee':  { lr: 3,    family: FAMILY.CONTEXT,  kind: 'fact', id: true },
  'role-topic-caller':  { lr: 2.6,  family: FAMILY.CONTEXT,  kind: 'fact', id: true },
  // 別々の出どころが同じ機能を指している。手がかり 1 本ぶんより強い。
  'role-topic-agree':   { lr: 3,    family: FAMILY.USAGE,    kind: 'inference' },
  // 手がかりが別々の機能を指している。名指しの邪魔になるので、下げる。
  'role-topic-conflict':{ lr: 0.35, family: FAMILY.CONTEXT,  kind: 'inference' },
});

/** その証拠は「目的に結びつける」ものか。裏打ちするだけのものか。 */
export function isIdentifying(code) {
  const e = Object.hasOwn(EVIDENCE, code) ? EVIDENCE[code] : null;
  return !!(e && e.id);
}

export function evidenceInfo(code) { return Object.hasOwn(EVIDENCE, code) ? EVIDENCE[code] : null; }
export function evidenceFamily(code) {
  const e = Object.hasOwn(EVIDENCE, code) ? EVIDENCE[code] : null;
  return e ? e.family : FAMILY.CONTEXT;
}
export function evidenceKind(code) {
  const e = Object.hasOwn(EVIDENCE, code) ? EVIDENCE[code] : null;
  return e ? e.kind : 'inference';
}

/* ── 動的アダプタの証拠契約 ──────────────────────────────────
 *
 * semantic/runtime のように実測から動的な code を生む証拠は、この表に
 * code と authority（family/kind/id）を明示的に登録する。fuse() は
 * EVIDENCE 表とこの表のどちらにも無い code を証拠として受理しない。
 * 生の object が kind:'verified' や id:true を名乗っても、表に登録の
 * ない限り何の効きも持たない（fail-closed）。
 */
export const ADAPTER_EVIDENCE = deepFreeze({
  'semantic-ir-proof':       { family: FAMILY.VERIFIED, kind: 'verified', id: false },
  'semantic-ir-observation': { family: FAMILY.USAGE,    kind: 'semantic', id: false },
  'runtime-field-verified':  { family: FAMILY.VERIFIED, kind: 'verified', id: false },
  'runtime-branch-verified': { family: FAMILY.VERIFIED, kind: 'verified', id: false },
});

/*
 * fuse() が受理する factory 出力の producer と mint 時 code を、caller から
 * コピー/改変できない module-private metadata に束縛する（#5972）。WeakMap は
 * spread/JSON/Object.getOwnPropertySymbols() のどれにも露出せず、通常 evidence と
 * dynamic adapter evidence の provenance を別 authority として保持する。
 */
const FACTORY_PROVENANCE = new WeakMap();
const STATIC_EVIDENCE_FACTORY = Symbol('hex-static-evidence-factory');
const ADAPTER_EVIDENCE_FACTORY = Symbol('hex-adapter-evidence-factory');

/**
 * 動的アダプタ証拠の型付き契約。
 * 登録されていない code は例外になる。family/kind/id は契約表が authority で、
 * 呼び出し側が上書きすることはできない。id を付ける証拠は EVIDENCE 表だけ。
 */
export function adapterEvidence(code, strength, detail, lr) {
  const info = Object.hasOwn(ADAPTER_EVIDENCE, code) ? ADAPTER_EVIDENCE[code] : null;
  if (!info) throw new TypeError(`unregistered-adapter-evidence-code:${code}`);
  const normalizedLr = finitePositiveLr(lr, 1);
  const item = {
    code,
    strength: strength == null ? 1 : finiteStrength(strength, 0),
    lr: normalizedLr,
    family: info.family,
    kind: info.kind,
    id: info.id,
    detail: detail || null,
  };
  FACTORY_PROVENANCE.set(item, { producer: ADAPTER_EVIDENCE_FACTORY, code, lr: normalizedLr });
  return item;
}

function finiteStrength(value, fallback = 0) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(1, value));
}
function finitePositiveLr(value, fallback = 1) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallback;
  return value;
}
function countAuthority(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  return fallback;
}

/**
 * 証拠 1 件。
 * @param {string} code    EVIDENCE の鍵
 * @param {number} [strength] 0..1。手がかりの濃さ。尤度比を lr^strength にする。
 * @param {any} [detail] 画面に出すための材料（名前・アドレス・回数…）
 * @param {number} [lr]
 */
export function evidence(code, strength, detail, lr) {
  const info = Object.hasOwn(EVIDENCE, code) ? EVIDENCE[code] : null;
  const s = strength == null ? 1 : finiteStrength(strength, 0);
  const fallbackLr = finitePositiveLr(info?.lr, 1);
  const explicitLr = typeof lr === 'number' && Number.isFinite(lr) && lr > 0;
  const normalizedLr = finitePositiveLr(lr, fallbackLr);
  const item = {
    code,
    strength: s,
    // 実測から作った尤度比があれば、表の既定値より優先する
    lr: normalizedLr,
    family: info ? info.family : FAMILY.CONTEXT,
    kind: info ? info.kind : 'inference',
    id: !!(info && info.id),
    detail: detail || null,
  };
  FACTORY_PROVENANCE.set(item, { producer: STATIC_EVIDENCE_FACTORY, code, lr: normalizedLr, explicitLr });
  return item;
}

/**
 * 排他性から尤度比を作る。
 *
 * このバイナリの N 個の関数のうち、その文言を参照しているのが k 個だけなら、
 * その観測は候補を N 個から k 個に絞ったのと同じ意味を持つ。だから素の効きは N/k。
 *
 * ただし「その文言が本当に目的を名指ししているか」は別の話なので、そこを掛けて割り引く。
 * 「攻撃力アップ:%d 基ダ×…」のように目的の語がそのまま入っているものは強く、
 * 「damage」がたまたま含まれているだけのものは弱い。
 *
 * @param {number} total   このバイナリの関数の総数
 * @param {number} users   その文言を参照している関数の数
 * @param {number} score   matchText の当てはまり（1 以上なら強い一致）
 */
function observationCount(value, absent) {
  if (value == null || value === 0) return absent;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return null;
  return value;
}

export function exclusiveLR(total, users, score, text) {
  const totalC = observationCount(total, 0);
  const usersC = observationCount(users, 1);
  if (totalC === null || usersC === null) return 0;
  if (totalC > 0 && users === 0) return 0;
  const n = Math.max(2, totalC);
  const k = Math.max(1, usersC);
  if (totalC > 0 && k >= totalC) return 0;
  if (typeof score !== 'number' || !Number.isFinite(score)) return 0;
  if (k > EXCLUSIVE_MAX_USERS) return 0;        // 何十か所からも使われる語は名指しではない
  if (!namesBehaviour(text)) return 0;
  /*
   * 目的の語がそのまま入っているものだけを名指しとして扱う。
   * ここを緩めて弱い一致まで数えると、`set_enemy001_zombie_revive.maanim` の
   * ようなアニメのファイル名が 50 本集まって 100% になる（実際になった）。
   * 素材のファイル名がたまたま 1 か所からしか使われていないのは当たり前で、
   * 排他的であること自体は、それが目的を名指ししている証拠にならない。
   */
  if (!(score >= EXCLUSIVE_MIN_SCORE)) return 0;
  return Math.max(1, Math.min(1e5, (n / k) * NAMES_THE_GOAL));
}

/*
 * その文言は「処理の中身」を名指ししているか。それとも素材の名前か。
 *
 * `skill_wave_attack.maanim` は攻撃という語を含み、しかもこのバイナリの中で
 * 1 か所からしか参照されていない。排他性だけで測ると満点になるが、
 * これはアニメのファイル名であって、攻撃力の計算をしている証拠ではない。
 * 実際これで、素材を読み込むだけの関数が本物の計算式より上に来ていた。
 *
 * 分ける手がかりは、開発者が誰に向けて書いたか。
 *   人に見せる文言 … `攻撃力アップ:%d 基ダ×(100+%d)÷100`
 *                    書式指定・空白・記号が入る。処理の中身を説明している。
 *   素材の名前     … `skill_wave_attack.maanim`
 *                    拡張子付きの識別子。何をするかは何も言っていない。
 */
function namesBehaviour(text) {
  if (text == null) return true;           // 文言が渡っていないなら判定しない
  if (typeof text !== 'string') return false;
  const s = text.trim();
  if (!s) return false;
  // 拡張子付きの識別子・パス＝素材（%d 付き素材パス・.maanim / .mamodel のように長い拡張子も含む）
  if (/^[\w./\\%+-]+\.[a-zA-Z][a-zA-Z0-9]{1,7}$/.test(s)) return false;
  if (/^(?:\/|\.\.?\/|[\w.%+-]+\/[\w.%+-]+\/)[\w./\\%+-]*$/.test(s)) return false;
  // 先頭 [TAG] / <TAG> を除去してログ・診断文言を検査する
  const stripped = s.replace(/^(?:\s*(?:\[[^\]]{1,40}\]|<[^>]{1,40}>)\s*[:\-]?\s*)+/, '').trim();
  if (!stripped) return false;
  // 英語のエラー・アサートログ接頭辞は、排他的な機能名指しではない（計算式表記は残す）
  if (/^(?:error|warning|warn|assert|assertion|fatal|debug|info|trace|log|err|crit|critical|panic|exception|undefined|invalid|failed|cannot|unable)\b/i.test(stripped) && !/[×÷]/.test(stripped)) return false;
  if (/\bassertion\s+failed\b/i.test(stripped)) return false;
  if (/\b[\w./\\-]+\.(?:c|cc|cpp|cxx|h|hh|hpp|hxx|m|mm|swift|java|kt|cs|js|mjs|ts|py|rs|go|lua|rb|php):\d+\b/i.test(stripped)) return false;
  if (/https?:\/\//i.test(stripped)) return false;
  if (/(?:->|::|=)/.test(stripped)) return false;
  if (/^\/(?:\\.|[^/\\\r\n])+\/[gimsuyvd]*$/.test(stripped)) return false;
  // C++ 関数シグネチャ・Qt Signal/Slot
  if (/^(?:(?:virtual|static|inline|const|constexpr|extern|unsigned|signed|volatile|override)\s+)*(?:void|bool|char|short|int|long|float|double|size_t|u?int(?:8|16|32|64)_t|auto|[A-Z]\w*(?:<[^>]+>)?)\s*[*&]?\s*[A-Za-z_~]\w*\s*\([^)]*\)(?:\s*(?:const|noexcept|override|final))*\s*;?$/.test(stripped)) return false;
  if (/^(?:[12][A-Za-z_]\w*\([^)]*\)|(?:SIGNAL|SLOT)\s*\(.+\))$/.test(stripped)) return false;
  // Objective-C メソッドシグネチャ・ブロック名
  if (/^(?:_+\d+)?[-+]\[[A-Za-z_]\w*(?:\([^)]*\))?\s+[A-Za-z0-9_:]+\](?:_block_invoke\w*)?$/.test(stripped)) return false;
  const printfSpecRe = /(?<!%)%(?:[1-9]\d*\$)?[-+#0]*(?:\*|\d+)?(?:\.(?:\*|\d+))?(?:(?:hh|ll|[hlztjL])?[diuoxXfFeEgGsc]|@)(?![A-Za-z0-9_])/;
  // 日本語の会話文・確認ダイアログ・エラーログ・複数行UI説明文は処理名指しではない（計算式・書式指定子付きは残す）
  if (/[ぁ-んァ-ヶ一-龥]/.test(stripped) && !/[×÷]/.test(stripped) && !printfSpecRe.test(stripped)) {
    // 疑問文・感嘆文・丁寧語/口語終止（〜ますか？ / 〜です！ / 〜よ！ / 〜ください / 〜見つかりません 等）
    if (/(?:ますか|ませんか|でしょうか|ください|ですよ|だよ|いるよ|ないよ|見つかりません|できません|ありません|上がりません|足りません|足りないよ|ませんでした|でした|です|ます)(?:[。！!？?]|（[^）]{1,40}）|\([^)]{1,40}\))*$/.test(stripped)) return false;
    if (/[？?！!]$/.test(stripped) && /[ぁ-ん]{2,}/.test(stripped)) return false;
    // 改行を含む複数行の日本語説明文・ヘルプ文（書式指定子を含まない）
    if (/\r?\n/.test(stripped)) return false;
  }
  // 実 printf / ObjC 書式指定子があれば人に見せる文言（%20p 等の URL エンコード・ポインタ指定子は除外）
  if (printfSpecRe.test(s)) return true;
  // 配列添字付きコード識別子（例: cdef_y_pri_strength[i]）
  if (/^[A-Za-z_][\w.]*\[[^\]]+\]$/.test(s)) return false;
  // 空白も日本語も持たない単一のコード識別子・ドット/スラッシュキー・マングル名・URL エンコード片
  if (!/\s/.test(s) && !/[ぁ-んァ-ヶ一-龥]/.test(s) && /^[A-Za-z0-9_.:/$+%-]+$/.test(s)) return false;
  return true;
}

/**
 * ふるまいの珍しさから尤度比を作る。
 *
 * 走査で見えた位置が 342 個あって、体力の形（減って・増えて・0 で止まって・
 * 減らす量がよそから来る）に当てはまるのが 4 個なら、その形に合っていること自体が
 * 候補を 342 個から 4 個に絞る。固定の ×7 では、この絞り込みを表せていなかった。
 *
 * ただし文言と違って、形は「その目的の値である」ことまでは言い切らない。
 * 体力の形をした値は、盾でも残弾でも耐久度でもありうる。だから割引は大きい。
 */
export function rarityLR(total, matching) {
  const totalC = observationCount(total, 0);
  const matchingC = observationCount(matching, 1);
  if (totalC === null || matchingC === null) return 0;
  if (totalC > 0 && matching === 0) return 0;
  const n = Math.max(2, totalC);
  const k = Math.max(1, matchingC);
  if (k >= n) return 0;
  return Math.max(1, Math.min(1e4, (n / k) * SHAPE_FITS_GOAL));
}

/* その形をした値が、本当にその目的の値である確からしさ。文言より低い。 */
const SHAPE_FITS_GOAL = 0.3;

/* これより多くの関数から参照されている文言は、名指しとして扱わない。 */
const EXCLUSIVE_MAX_USERS = 2;
/* 目的の語がそのまま入っていること（weak な当たりは名指しではない）。 */
const EXCLUSIVE_MIN_SCORE = 0.9;
/* その文言が本当に目的を名指ししている確からしさ。 */
const NAMES_THE_GOAL = 0.25;
/* 同じ主張を何本も数えないための上限（別々の文言でも 4 本まで）。 */
export const EXCLUSIVE_MAX_STRINGS = 4;

/*
 * 同じ系統の証拠が重なったときの割引。
 * 1 件目はそのまま、2 件目は半分、3 件目は 1/4 …と効きを落とす。
 * 「名前が 3 通りの書き方で一致した」を 3 つぶんの証拠として数えないため。
 *
 * ただし名指しだけは落とし方を緩める。`_hp` と `hp` と `HP` の一致は
 * 同じ 1 つの名前を 3 通りに読んだだけだが、
 *
 *   「攻撃力アップ:%d 基ダ×(100+%d+[コンボ:%d])÷100」
 *   「撃破時攻撃力アップ:%d 基ダ×(100+%d)÷100」
 *   「本能玉ダメージアップ:%d 攻撃力:%d +%d%」
 *
 * は、開発者が別々の場面について別々に書いた 3 つの文で、
 * そのどれもがこの関数だけから参照されている。1 つを 3 通りに読んだのとは違う。
 * ここを同じ割引にすると、文言を 4 本持つ本物と 1 本しか無い隣が並んでしまう。
 */
const DAMPING_RATE = { [FAMILY.NAMING]: 0.45 };

function damping(nth, family) {
  if (nth <= 0) return 1;
  const rate = Object.hasOwn(DAMPING_RATE, family) ? DAMPING_RATE[family] : 1.2;
  return 1 / (1 + nth * rate);
}

const LN = Math.log;
const LN_10 = LN(10);
const DEFAULT_FAMILY_LOG_CAP = LN(20);
const FAMILY_LOG_CAP = Object.freeze(
  Object.fromEntries(Object.entries(FAMILY_CAP).map(([k, v]) => [k, LN(v)]))
);
const REGISTERED_CODE_GROUP = (() => {
  const map = Object.create(null);
  for (const table of [EVIDENCE, ADAPTER_EVIDENCE]) {
    for (const code of Object.keys(table)) {
      if (Object.hasOwn(map, code)) continue;
      let resolved = null;
      for (const [re, g] of CODE_GROUP) {
        if (re.test(code)) { resolved = g; break; }
      }
      if (!resolved) {
        const fam = table[code].family;
        const fg = Object.hasOwn(FAMILY_GROUP, fam) ? FAMILY_GROUP[fam] : null;
        if (typeof fg === 'string' && CANONICAL_GROUPS.has(fg)) resolved = fg;
      }
      map[code] = resolved;
    }
  }
  return Object.freeze(map);
})();

/**
 * 証拠を合成する。
 *
 * @param {Array} items    evidence() の配列
 * @param {any} opts
 *   candidates  候補の総数（事前オッズをここから決める）。省略時は 200。
 *   absent      「そもそもこのバイナリに答えが無い」ぶんの重み。既定 40。
 *   prior       事前確率を直接与えたいとき（0..1）
 * @returns {{logOdds, probability, prior, items, families, verified, byFamily}}
 */
export function fuse(items, opts) {
  const o = opts || {};
  const evidenceTable = resolveEvidenceTableV2(o.evidenceTable);
  const familyLogCapMap = (() => {
    const base = evidenceTable ? { ...evidenceTable.familyLogCaps } : { ...FAMILY_LOG_CAP };
    if (o.familyCaps && typeof o.familyCaps === 'object') {
      for (const [fam, capVal] of Object.entries(o.familyCaps)) {
        if (typeof capVal === 'number' && Number.isFinite(capVal) && capVal > 1) {
          base[fam] = LN(capVal);
        }
      }
    }
    return base;
  })();
  /*
   * 事前オッズは候補の数から決める。ここで大事なのは、選択肢の中に
   * **「どれでもない」** を必ず入れておくこと。値が 5 個しかないバイナリで
   * 「5 個のうちどれか」を前提にすると、ろくな根拠がなくても 20% から始まってしまう。
   * 実際には「この目的の値は、このバイナリには無い」ことの方が多い。
   */
  const absent = countAuthority(o.absent, 40);
  const candidates = countAuthority(o.candidates, 200);
  const n = Math.max(2, candidates + absent);
  const prior = typeof o.prior === 'number' && Number.isFinite(o.prior)
    ? Math.max(1e-9, Math.min(0.5, o.prior))
    : 1 / n;
  let logOdds = LN(prior / (1 - prior));

  // 系統ごとに、割引を掛けながら足す（正の寄与上限は負の証拠と分離して管理する）
  const perFamily = new Map();
  const posPerFamily = new Map();
  const counted = new Map();          // 同じ code が何回目か（正の寄与のみ進める）
  const detailed = [];

  const identifying = [];
  const corroborating = [];
  if (items) {
    for (let i = 0; i < items.length; i++) {
      const x = items[i];
      if (!x || !x.code) continue;
      /*
       * fuse() は evidence() / adapterEvidence() の出力だけを受理する。
       * 生の object が family/kind/id/lr/strength を自由に名乗ることを許すと、
       * EVIDENCE 表に無い code だけで confirmed を捏造できる（#5972）。
       * factory 出力は mint 時 producer + code から authority を再導出し、
       * 呼び出し側の family/kind/id や後付け code mutation は採用しない。
       * lr だけは実測チャネルとして factory が明示的に渡した値を優先する
       * （family cap が歯止めになる）。
       */
      const provenance = FACTORY_PROVENANCE.get(x);
      if (!provenance) {
        throw new TypeError(`raw-evidence-item-rejected:${x && x.code}`);
      }
      if (!Object.is(provenance.code, x.code)) {
        throw new TypeError('evidence-code-mutated');
      }
      const info = provenance.producer === ADAPTER_EVIDENCE_FACTORY
        ? (Object.hasOwn(ADAPTER_EVIDENCE, provenance.code) ? ADAPTER_EVIDENCE[provenance.code] : null)
        : (Object.hasOwn(EVIDENCE, provenance.code) ? EVIDENCE[provenance.code] : null);
      /*
       * family/kind/id の authority は producer に対応する表が持つ。通常 evidence()
       * から adapter-only code を mint しても ADAPTER_EVIDENCE authority は得られず、
       * 表に無い static code と同じ弱い既定（CONTEXT / inference / 非識別）に落ちる。
       */
      const strength = finiteStrength(x.strength, x.strength == null ? 1 : 0);
      const effectiveLr = (
        !provenance.explicitLr
        && provenance.producer === STATIC_EVIDENCE_FACTORY
        && evidenceTable
        && Object.hasOwn(evidenceTable.lrTable, provenance.code)
      ) ? evidenceTable.lrTable[provenance.code].lr : provenance.lr;
      const item = {
        code: provenance.code,
        strength,
        lr: effectiveLr,
        family: info ? info.family : FAMILY.CONTEXT,
        kind: info ? info.kind : 'inference',
        id: !!(info && info.id),
        detail: x.detail || null,
      };
      const rawDelta = LN(Math.max(1e-6, item.lr)) * strength;
      const entry = { item, rawDelta, absDelta: Math.abs(rawDelta) };
      identifying.push(entry); // temporary staging for pre-pooling
    }
  }

  // Pre-pool positive entries by strongest rawDelta first (independent of id flag), preserving all counter-evidence (rawDelta <= 0).
  const staged = identifying.splice(0, identifying.length);
  const posStaged = staged.filter((e) => e.rawDelta > 0).sort((a, b) => (b.rawDelta - a.rawDelta) || (a.item.code < b.item.code ? -1 : a.item.code > b.item.code ? 1 : 0));
  const negStaged = staged.filter((e) => e.rawDelta <= 0);
  const preSeenSourceKeys = new Set();
  const preSeenCorrGroups = new Set();
  const keptEntries = [...negStaged];
  for (const e of posStaged) {
    const srcKey = typeof e.item.detail?.sourceKey === 'string' && e.item.detail.sourceKey ? e.item.detail.sourceKey : null;
    if (srcKey) {
      if (preSeenSourceKeys.has(srcKey)) continue;
      preSeenSourceKeys.add(srcKey);
    }
    const corrGrp = CODE_TO_CORRELATED_GROUP.get(e.item.code);
    if (corrGrp) {
      if (preSeenCorrGroups.has(corrGrp)) continue;
      preSeenCorrGroups.add(corrGrp);
    }
    keptEntries.push(e);
  }
  for (const e of keptEntries) {
    if (e.item.id) identifying.push(e);
    else corroborating.push(e);
  }
  /*
   * 目的に結びつける証拠を先に処理する。そのあとで、裏打ちの証拠を
   * 「結びつきがどれだけ強いか」に応じて割り引く。順番に意味がある。
   * 効きの大きいものから採る。割引は後ろに回した方が損が小さい。
   */
  const byAbsDelta = (a, b) => b.absDelta - a.absDelta;
  identifying.sort(byAbsDelta);
  corroborating.sort(byAbsDelta);

  const posPerGroup = new Map();
  const seenSourceKeys = new Set();
  const seenCorrelatedGroups = new Set();
  const GROUP_LOG_CAP = {
    [GROUP.METADATA]: Math.log(9600),
    [GROUP.DATAFLOW]: Math.log(6000),
  };

  const apply = (entry, scale) => {
    const it = entry.item;
    const family = it.family || FAMILY.CONTEXT;
    const key = family + ':' + it.code;
    const sourceKey = typeof it.detail?.sourceKey === 'string' && it.detail.sourceKey ? it.detail.sourceKey : null;

    // 1 件の効き（対数オッズ）。打ち消す証拠（delta <= 0）は重複割引・上限の消費を行わない。
    let delta = entry.rawDelta;
    let nth = 0;
    if (delta > 0) {
      // 同一観測出所（sourceKey）または同一相関グループから派生した複数の正証拠は最強の1件にプーリングし、独立グループ水増しを防ぐ。
      if (sourceKey) {
        if (seenSourceKeys.has(sourceKey)) return 0;
        seenSourceKeys.add(sourceKey);
      }
      const corrGrp = CODE_TO_CORRELATED_GROUP.get(it.code);
      if (corrGrp) {
        if (seenCorrelatedGroups.has(corrGrp)) return 0;
        seenCorrelatedGroups.add(corrGrp);
      }
      nth = counted.get(key) || 0;
      counted.set(key, nth + 1);
      delta *= damping(nth, family) * scale;

      // 系統ごとの上限。正の寄与だけで管理し、負の証拠が上限枠を水増ししないようにする。
      const cap = Object.hasOwn(familyLogCapMap, family) ? familyLogCapMap[family] : DEFAULT_FAMILY_LOG_CAP;
      const posAlready = posPerFamily.get(family) || 0;
      const room = Math.max(0, cap - posAlready);
      if (delta > room) delta = room;

      // 同一出どころグループ（例: METADATA の NAME+CONTEXT 跨ぎ）の上限を強制し、相関証拠の積算膨張を防ぐ。
      const g = canonicalRegisteredGroup(it.code);
      if (g && Object.hasOwn(GROUP_LOG_CAP, g)) {
        const gAlready = posPerGroup.get(g) || 0;
        const gRoom = Math.max(0, GROUP_LOG_CAP[g] - gAlready);
        if (delta > gRoom) delta = gRoom;
        posPerGroup.set(g, gAlready + delta);
      }
      posPerFamily.set(family, posAlready + delta);
    }
    perFamily.set(family, (perFamily.get(family) || 0) + delta);

    if (delta !== 0) {
      logOdds += delta;
      detailed.push(Object.assign({}, it, {
        applied: delta,
        factor: Math.exp(delta),         // 「×12 倍」として出せる形
        nth,
      }));
    }
    return delta;
  };

  let idLogOdds = 0;
  for (let i = 0; i < identifying.length; i++) {
    const d = apply(identifying[i], 1);
    if (d > 0) idLogOdds += d;
  }

  /*
   * 裏打ちの証拠の効き。
   *
   * 「4 バイトの整数で、バトルのクラスにあって、読んで計算して書き戻されている」は、
   * その値が **ゲームの数値であること** の証拠にはなるが、**どの数値か** は言っていない。
   * だから目的への結びつきが無いときは、ほとんど効かせない（2 割）。
   * 結びつきが十分に強ければ（10 倍以上）、そのまま効かせる。
   */
  const scale = 0.2 + 0.8 * Math.max(0, Math.min(1, idLogOdds / LN_10));
  for (let i = 0; i < corroborating.length; i++) apply(corroborating[i], scale);

  const families = new Set();
  /*
   * 出どころで束ねた数も一緒に返す。
   *
   * 系統が 3 つあっても、それが全部クラス表から来ていれば独立した 3 つではない。
   * 合成そのものはこれまでどおり系統で行い（数字は変えない）、
   * 「どれだけ独立しているか」を別に持って、判定と画面に渡す。
   */
  const byGroup = new Map();
  let verified = 0;
  for (const d of detailed) {
    if (d.applied > 0) {
      families.add(d.family);
    }
    if (typeof d.applied === 'number' && Number.isFinite(d.applied) && d.applied !== 0) {
      const g = canonicalRegisteredGroup(d.code);
      if (g) byGroup.set(g, (byGroup.get(g) || 0) + d.applied);
    }
    if (d.kind === 'verified' && d.applied > 0) verified++;
  }
  const positiveGroups = [];
  for (const [g, sum] of byGroup.entries()) {
    if (sum > 0) positiveGroups.push(g);
  }

  /*
   * 命令まで降りて確かめていないものは、確かさの天井を下げる。
   *
   * このファイルの冒頭に書いてあるきまりの 2 番目
   * 「確定を名乗れるのは、逆アセンブルして確かめた証拠があるときだけ」は、
   * これまで decide() の判定にしか効いていなかった。確率のほうは素通しで、
   * 表に書いてあることを足しただけの候補が 100.000% と出ていた。
   *
   * それは表示として嘘であるだけでなく、本物と 2 位を並ばせて
   * 「2 位との差が足りない」を作り出していた。実測したものと、
   * していないものが、同じ 100% で並んでいたため。
   */
  const rawLogOdds = logOdds;
  if (!verified) logOdds = Math.min(logOdds, UNVERIFIED_CEIL);

  const rawProbability = 1 / (1 + Math.exp(-logOdds));
  const calSource = o.calibration === null || o.calibration === false
    ? null
    : (o.calibration !== undefined ? o.calibration : (evidenceTable ? evidenceTable.calibrationCurve : null));
  const calPts = validCalibrationPoints(calSource);
  const calibrated = calPts.length > 0;
  const probability = calibrated ? calibrateProbability(rawProbability, calPts) : rawProbability;

  return {
    logOdds,
    rawLogOdds,
    probability, rawProbability, calibrated,
    prior,
    items: detailed.sort((a, b) => b.applied - a.applied),
    families: Array.from(families),
    groups: positiveGroups,
    independentGroups: positiveGroups.length,
    byGroup: Object.fromEntries(byGroup),
    verified,
    identifying: idLogOdds,
    corroborationScale: scale,
    byFamily: Object.fromEntries(perFamily),
  };
}

/* ── 決着 ────────────────────────────────────────────────────
 *
 * 「一発で確定させる」のがこのツールの狙いだが、確定と言えないものを
 * 確定と言うのは、何も言わないより悪い。だから条件は厳しくする。
 *
 *   確定 (confirmed)  … 逆アセンブルで確かめた証拠が 1 つ以上あり、
 *                       **独立した証拠群が 3 つ以上**、確からしさ 99% 以上、
 *                       2 位との差が 20 倍以上。
 *   有力 (likely)     … 確からしさ 85% 以上で、2 位との差が 4 倍以上。
 *   割れている (ambiguous) … 上位が拮抗している。何が足りないかを言う。
 *   なし (none)
 *
 * 「独立」は **系統 (family) ではなく出どころ (group)** で数える。
 * ここを系統で数えていたのが、このファイルにあった一番大きな論理の穴だった。
 * 名前・プロパティ名・クラスの担当は系統としては別でも、出どころは 1 つ
 * （Objective-C のクラス表）なので、3 つ揃っても独立した 3 つではない。
 *
 * 確からしさについて:
 *   fusion.calibrated が false のあいだ、ここで比べている 0.99 は
 *   **手設定の尤度比から出した確信度スコア**であって、頻度としての確率ではない。
 *   hold-out corpus の校正曲線を fuse({calibration}) に渡したときだけ確率になる。
 *   しきい値そのものはどちらの場合も同じ向きに効くので共通で使うが、
 *   「99% 当たる」と読み替えてはいけない。画面も % ではなく段階で出している
 *   （narrate.js probabilityText）。
 *
 *   2 位との差 (margin) は校正前の logOdds で測る。校正は単調変換なので
 *   順位は変わらないが、差の大きさは校正後の確率から測ってはいけない
 *   （天井付近で潰れて、拮抗していても差が大きく見える）。
 */

export const VERDICT = {
  CONFIRMED: 'confirmed',
  LIKELY: 'likely',
  AMBIGUOUS: 'ambiguous',
  NONE: 'none',
};

/*
 * groups は「独立した出どころの数」。系統 (family) の数ではない。
 * ここを families にしていたころ、metadata から来た 2 系統 + dataflow 1 系統で
 * 「独立が 3 つ」を満たしてしまい、実質 2 つの出どころで確定と言っていた。
 */
const CONFIRM = { p: 0.99, margin: LN(20), groups: 3 };
const LIKELY = { p: 0.85, margin: LN(4) };
/* 命令で確かめていないものが名乗れる上限（97%）。確定の 99% には届かせない。
   calib.js の groupedFusion も同じ天井を使う（歯止めを 2 か所で持たない）。 */
export const UNVERIFIED_CEIL = LN(0.97 / 0.03);
/*
 * ここを下回ったら、名前を出さない。
 * 5% は「20 個に 1 個は当たる」で、答えとして見せられる下限としてはぎりぎり。
 * これより低いものを画面に出すくらいなら、見つからなかったと言う方がいい。
 */
const AMBIGUOUS_FLOOR = 0.05;

const VERDICT_ORDER = { none: 0, ambiguous: 1, likely: 2, confirmed: 3 };

/** 決着の強さを比べる。UI と auto.js の並び替えはこれ 1 本に寄せる。 */
export function verdictRank(v) { return Object.hasOwn(VERDICT_ORDER, v) ? VERDICT_ORDER[v] : 0; }

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function unitInterval(value) {
  const n = finiteNumber(value);
  return n !== null && n >= 0 && n <= 1 ? n : null;
}

function nonNegativeNumber(value) {
  const n = finiteNumber(value);
  return n !== null && n >= 0 ? n : null;
}

function verificationAuthority(value) {
  if (value === true) return true;
  const n = finiteNumber(value);
  return n !== null && n > 0;
}

function fusionAuthority(fusion) {
  const f = fusion || {};
  return {
    logOdds: finiteNumber(f.logOdds),
    probability: unitInterval(f.probability),
    verified: verificationAuthority(f.verified),
    identifying: nonNegativeNumber(f.identifying),
  };
}

/*
 * P4 — #9418 の global 3-group policy を production で決着させる field 専用の
 * 信頼できる 2 系統の例外。
 *
 *   likely = p/margin の既存しきい値 + ( independentGroups >= 3
 *            OR {metadata, structural} の厳密一致の 2 系統 )
 *
 * confirmed の条件は P4 で変更しない（2 系統では confirmed 不可のまま）。
 * identifying が無いときの likely → ambiguous の下落も後段の共通処理のまま。
 *
 * 例外は group 名の文字列比較だけでは通さない:
 *   - independentGroupCount() と同じ canonical 検証を通す。
 *   - items から数え直した出どころと、記録された groups / independentGroups が
 *     食い違う・重複している・未知の group を含む場合は fail-closed
 *     （group 情報の偽装や重複で例外を通さない）。
 *   - 組み合わせは {metadata, structural} の厳密一致のみ。
 *     dataflow を含む metadata+dataflow / structural+dataflow は例外にしない
 *     （DSDA-Doom location の false-likely がこの経路に入るため）。
 *   - allowTrustedTwoGroup を渡さない location / function 経路には効かない
 *     （field 専用。opts が true のときだけ有効）。
 */
const TRUSTED_LIKELY_GROUPS = Object.freeze([GROUP.METADATA, GROUP.STRUCTURAL]);

/*
 * P4 strong-verdict admission must not use groupOf()'s legacy unknown→metadata
 * fallback as authority. Resolve only registered evidence codes here.
 */
function canonicalRegisteredGroup(code) {
  if (typeof code !== 'string') return null;
  return Object.hasOwn(REGISTERED_CODE_GROUP, code) ? REGISTERED_CODE_GROUP[code] : null;
}

/* 観測された出どころの集合。検証を通せなければ null（＝例外は通らない）。 */
function observedGroupSet(fusion, evidenceItems) {
  if (!fusion || typeof fusion !== 'object') return null;
  if (!Array.isArray(fusion.groups)) return null;
  const sourceItems = Array.isArray(fusion.items) ? fusion.items : evidenceItems;
  if (!Array.isArray(sourceItems)) return null;

  const netByGroup = new Map();
  for (const it of sourceItems) {
    if (!it || typeof it !== 'object') return null;
    if (typeof it.applied !== 'number' || !Number.isFinite(it.applied)) return null;
    if (it.applied === 0) continue;
    const g = canonicalRegisteredGroup(it.code);
    if (!g) return null;
    netByGroup.set(g, (netByGroup.get(g) || 0) + it.applied);
  }
  const itemsSet = new Set();
  for (const [g, sum] of netByGroup.entries()) {
    if (sum > 0) itemsSet.add(g);
  }
  if (!itemsSet.size) return null;

  const recordedSet = new Set();
  for (const g of fusion.groups) {
    if (typeof g !== 'string' || !CANONICAL_GROUPS.has(g)) return null;
    recordedSet.add(g);
  }
  if (fusion.groups.length !== recordedSet.size) return null;
  if (!Number.isSafeInteger(fusion.independentGroups) || fusion.independentGroups !== recordedSet.size) return null;

  if (itemsSet.size !== recordedSet.size) return null;
  for (const g of itemsSet) if (!recordedSet.has(g)) return null;
  return itemsSet;
}

/* likely の出どころ条件。independent >= 3 はこれまでどおり。P4 例外は opts 明示時のみ。 */
function likelyGroupsGate(fusion, independent, opts) {
  if (independent >= CONFIRM.groups) return true;
  if (!opts || opts.allowTrustedTwoGroup !== true) return false;
  if (independent !== TRUSTED_LIKELY_GROUPS.length) return false;
  const observed = observedGroupSet(fusion, opts.trustedTwoGroupItems);
  if (!observed || observed.size !== TRUSTED_LIKELY_GROUPS.length) return false;
  for (const g of TRUSTED_LIKELY_GROUPS) if (!observed.has(g)) return false;
  return true;
}

/**
 * 1 位 / 2 位の fusion から決着を出す核。
 *
 * production decide() と measurement replay（scripts/pinpoint-confidence-policy.mjs）
 * が同じ判定を共有するための export。判定ロジックの複製は作らない。
 * ranked リストに依存する部分（top/runnerUp の同定、maxVerdict の天井）は
 * decide() 側に残す。
 *
 * @param {any} topFusion
 * @param {any} runnerFusion
 * @param {any} [opts]  maxVerdict / allowTrustedTwoGroup（field 経路のみ true）
 * @returns {{verdict, margin, marginRatio, independentGroups, missing:Array<string>}}
 */
export function verdictForFusions(topFusion, runnerFusion, opts) {
  const authority = fusionAuthority(topFusion);
  const rivalAuthority = runnerFusion ? fusionAuthority(runnerFusion) : null;
  const margin = authority.logOdds === null
    ? -Infinity
    : (!runnerFusion ? Infinity
      : (rivalAuthority.logOdds !== null
        ? authority.logOdds - rivalAuthority.logOdds : -Infinity));
  const marginRatio = margin === Infinity ? Infinity : Math.exp(margin);
  const probability = authority.probability === null ? 0 : authority.probability;

  const missing = [];
  /*
   * まず、目的に結びつける証拠があるか。
   * これが無いまま確定を名乗ると「防御力を探したら HP が確定で出る」ことになる。
   * 命令で確かめたかどうかとは、まったく別の話。
   */
  if (!(authority.identifying > 0)) missing.push('need-name-evidence');
  if (!authority.verified) missing.push('need-verification');
  /*
   * 独立性は出どころ (group) で数える。系統 (family) では数えない。
   * families は説明用に残してあるが、確定の条件には一切使わない。
   */
  const independent = independentGroupCount(topFusion);
  if (independent < CONFIRM.groups) missing.push('need-independent-evidence');
  if (probability < CONFIRM.p) missing.push('need-more-evidence');
  if (margin < CONFIRM.margin) missing.push('need-separation');
  if (opts && opts.hasUnverifiedNameRival === true) missing.push('unverified-rival');

  let verdict = VERDICT.NONE;
  if (!missing.length) verdict = VERDICT.CONFIRMED;
  /*
   * 有力 (likely) も確定と同じく独立した出どころを 3 つ以上要する。
   * 確からしさと 2 位との差だけでは、検証済み truth が存在するのに別候補を
   * "likely" と断言する false-likely が起きる (DSDA-Doom real ARM64 holdout:
   * top-1 offset 148 momz が p0.91 margin 3.8 で likely、truth offset 196 health は
   * rank 4 で verify 済み/未検証を問わず groups=2 のまま)。強い binary-grounded
   * evidence が実質 tie したとき最後に残る loc-shared / breadth / weak / correlated /
   * saturated の差だけでは strong verdict を名乗らせない。足りないときは
   * ambiguous に落とし、missing の need-independent-evidence が理由として残る。
   *
   * P4: field 経路のみ（allowTrustedTwoGroup）、{metadata, structural} の厳密一致の
   * 2 系統なら likely を許可する（p/margin しきい値は変更なし）。dataflow を含む組は
   * likelyGroupsGate が拒否する。
   */
  else if (probability >= LIKELY.p && margin >= LIKELY.margin && likelyGroupsGate(topFusion, independent, opts)) verdict = VERDICT.LIKELY;
  else if (probability >= 0.35 ||
    (runnerFusion && margin < LIKELY.margin && probability >= AMBIGUOUS_FLOOR)) {
    /*
     * 「上位が拮抗している」だけで割れていると言ってはいけない。
     * 確からしさが 0 のものどうしも拮抗する。それは割れているのではなく、
     * 何も見つかっていない。ここを緩くしていたせいで、HP を探した人の画面に
     * 「絞りきれていません／VideoFrameLoggingBufferService.curIdx／確からしさ 0%」
     * が出ていた。名前が出れば、読む人はそれを答えとして受け取る。
     */
    verdict = VERDICT.AMBIGUOUS;
  } else verdict = VERDICT.NONE;

  /*
   * 目的に結びつく手がかりが無いものは、どれだけ形が確かでも「見つかった」とは言わない。
   * 「バトルのクラスにある、読み書きされている 4 バイトの整数」は、
   * 防御力の答えではなく、ただのゲームの数値でしかない。
   */
  if (!(authority.identifying > 0) && verdictRank(verdict) > verdictRank(VERDICT.AMBIGUOUS)) {
    verdict = VERDICT.AMBIGUOUS;
  }

  return { verdict, margin, marginRatio, independentGroups: independent, missing };
}

/**
 * 並べた候補から結論を出す。
 *
 * @param {Array} ranked  [{fusion:{logOdds, probability, verified, independentGroups}, ...}] 降順
 * @param {any} [opts]
 *   maxVerdict  これより上には行かせない。名前が読めない相手（クラス表のない
 *               バイナリの「+0x20 の値」など）を「確定」と呼ばないために使う。
 *   objectUnknown  1 位が「持ち主の分からないずらし幅」だけの場所（REG-LOCATION-OBJECT）。
 *   allowTrustedTwoGroup  P4 の 2 系統（metadata+structural）例外を許す。
 *               field 経路だけ true を渡す（location / function には渡さない）。
 * @returns {{verdict, top, runnerUp, margin, marginRatio, independentGroups,
 *            missing:Array<string>}}
 */
export function decide(ranked, opts) {
  const list = (ranked || []).filter((c) => c && c.fusion);
  if (!list.length) return { verdict: VERDICT.NONE, top: null, runnerUp: null, margin: 0, marginRatio: 1, independentGroups: 0, missing: ['no-candidate'] };

  const top = list[0];
  const runnerUp = list[1] || null;
  /* 決着本体は verdictForFusions（production と measurement replay の共有核）。 */
  const core = verdictForFusions(top.fusion, runnerUp ? runnerUp.fusion : null, opts);
  let verdict = core.verdict;
  const margin = core.margin;
  const marginRatio = core.marginRatio;
  const independent = core.independentGroups;
  const missing = core.missing;

  /*
   * 名前が読めない相手（クラス表のないバイナリの「+0x20 の値」）は、
   * どれだけ形が確かめられても確定とは呼ばない。名前が無いこと自体が
   * 「足りないもの」なので、天井に当たったかどうかに関わらず必ず書き残す。
   */
  const cap = opts && opts.maxVerdict;
  if (typeof cap === 'string' && Object.hasOwn(VERDICT_ORDER, cap) && verdict !== VERDICT.NONE) {
    if (verdictRank(verdict) > verdictRank(cap)) verdict = cap;
    if (!missing.includes('no-name')) missing.push('no-name');
  }

  if (opts && opts.objectUnknown === true && verdict !== VERDICT.NONE) {
    if (verdictRank(verdict) > verdictRank(VERDICT.AMBIGUOUS)) verdict = VERDICT.AMBIGUOUS;
    missing.push('need-object-identity');
  }

  return { verdict, top, runnerUp, margin, marginRatio, independentGroups: independent, missing };
}

/*
 * REG-LOCATION-OBJECT (tests/pinpoint-location-object.test.mjs)
 *
 * 「+0x28 の値」は、どの構造体の +0x28 かが分からなければ 1 つの場所ではない。
 * 目的の文言を持つ関数が 2 つとも +0x28 を触っていても、別々の物かもしれない。
 * 公開ゲーム flare では std::map の要素数 (+0x28) が、攻撃・ダメージ・アイテム・
 * 待ち時間の 4 つで「有力」になっていた。構造体の定義と照合できた ELF 17 本の
 * 有力 32 件のうち、14 件はその位置に目的らしい名前の値がどの構造体にも無かった。
 * だから持ち主が分かるまでは有力と言わず、候補として残す。「書き換わる」(loc-rmw)
 * だけでは足りない。減らす量や上限の組まで命令で読めた場所 (loc-drain-verified など、
 * 目的に結びつく確認) は、その 1 か所を開いて見せられるので対象にしない。
 * 持ち主の分かる場所に、分からない場所の証拠が混ざったもの (ownerMixed) も同じ扱い。
 */
export function objectUnknown(place, identity) {
  return (identity == null || place?.ownerMixed === true) && !(place?.evidence || []).some((e) =>
    Object.hasOwn(EVIDENCE, e.code) && EVIDENCE[e.code].kind === 'verified' && EVIDENCE[e.code].id === true);
}

const UNKNOWN_OBJECT_ODDS = Math.log(0.35 / 0.65);
/** 決着が同じ候補を比べるときの強さ。C++ 側は auto_control.cpp の strength()。 */
export function pinStrength(pin) {
  if (pin?.namedValue) return 0.5; // REG-NAMED-VALUE-FIRST
  const p = Number(pin?.top?.fusion?.probability || 0);
  return pin?.top?.objectUnknown === true ? Math.min(p, 0.35) : p;
}

/**
 * 値の名前 (field)・場所を比べた答え current と、処理 fn のどちらを採るか。C++ 側は auto_control.cpp の step()。
 * REG-NAMED-VALUE-FIRST: 名前の隣の値を変える処理があれば、決着していない場所は競わせない。
 * 場所 0.97 が値 0.6 に勝ち、処理 0.5 がその場所に勝つと、処理に勝つはずの値が消えていた。
 */
export function pickWithFunction(beats, fn, field, current) {
  const place = fn?.namedValue && current?.kind === 'location' && verdictRank(current.verdict) <= verdictRank(VERDICT.AMBIGUOUS);
  const rival = place ? field ?? null : current;
  return beats(fn, rival) ? fn : rival;
}

/** 確率 → ★ の数。決着の言葉と食い違わないように、ここで一本化する。 */
export function starsOf(probability, verdict) {
  if (verdict === VERDICT.CONFIRMED) return 5;
  /*
   * ambiguous に落とした top が raw 確率だけで 4★ になると、決着 (ambiguous) と
   * 表示 (likely 相当の 4★) が食い違う。DSDA は p0.91 margin 45x でも groups=2 で
   * ambiguous であり、4★ は嘘になる。ambiguous の表示は 3★ を上限にする。
   * runner-up 用の verdict=null (決定なし、raw 強度) はそのままにする。
   */
  if (verdict === VERDICT.AMBIGUOUS) {
    if (probability >= 0.5) return 3;
    if (probability >= 0.15) return 2;
    return 1;
  }
  if (probability >= 0.85) return 4;
  if (probability >= 0.5) return 3;
  if (probability >= 0.15) return 2;
  return 1;
}

/**
 * 内訳を、画面にそのまま並べられる形にまとめる。
 * 同じ理由が何度も出ないよう、code ごとに束ねて効きの大きい順にする。
 */
export function explain(fusion, limit = 12) {
  if (!fusion || !Array.isArray(fusion.items)) return [];
  const merged = new Map();
  for (const it of fusion.items) {
    const key = it.code;
    if (!merged.has(key)) {
      merged.set(key, {
        code: it.code, family: it.family, kind: it.kind,
        applied: 0, count: 0, detail: it.detail,
      });
    }
    const m = merged.get(key);
    m.applied += it.applied;
    m.count++;
    if (!m.detail) m.detail = it.detail;
  }
  return Array.from(merged.values())
    .map((m) => Object.assign(m, { factor: Math.exp(m.applied) }))
    .sort((a, b) => Math.abs(b.applied) - Math.abs(a.applied))
    .slice(0, limit);
}

function validCalibrationPoints(curve) {
  if (!Array.isArray(curve)) return [];
  return curve
    .filter((p) => p && typeof p.score === 'number' && Number.isFinite(p.score)
      && typeof p.observed === 'number' && Number.isFinite(p.observed))
    .sort((a, b) => a.score - b.score);
}

/** Apply a monotone hold-out calibration curve [{score, observed}]. */
export function calibrateProbability(score, curve) {
  if (typeof score !== 'number' || !Number.isFinite(score)) return 0;
  const pts = validCalibrationPoints(curve);
  if (!pts.length) return Math.max(0, Math.min(1, score));
  if (score <= pts[0].score) return Math.max(0, Math.min(1, pts[0].observed));
  for (let i = 1; i < pts.length; i++) {
    if (score > pts[i].score) continue;
    const a = pts[i - 1], b = pts[i];
    const t = (score - a.score) / Math.max(1e-12, b.score - a.score);
    return Math.max(0, Math.min(1, a.observed + (b.observed - a.observed) * t));
  }
  return Math.max(0, Math.min(1, pts[pts.length - 1].observed));
}

/** Brier score and reliability bins for a labelled hold-out corpus. */
export function calibrationReport(samples, binCount = 10) {
  const list = Array.isArray(samples) ? samples : [];
  const valid = list.filter((x) => x && typeof x.score === 'number' && Number.isFinite(x.score) && (x.outcome === 0 || x.outcome === 1));
  const count = typeof binCount === 'number' && Number.isSafeInteger(binCount) && binCount >= 2 && binCount <= 100 ? binCount : 10;
  const bins = Array.from({ length: count }, () => ({ count: 0, predicted: 0, observed: 0 }));
  let sum = 0;
  for (const x of valid) {
    const p = Math.max(0, Math.min(1, x.score));
    sum += (p - x.outcome) ** 2;
    const b = bins[Math.min(bins.length - 1, Math.floor(p * bins.length))];
    b.count++; b.predicted += p; b.observed += x.outcome;
  }
  return {
    count: valid.length,
    brier: valid.length ? sum / valid.length : null,
    bins: bins.filter((b) => b.count).map((b) => ({
      count: b.count, predicted: b.predicted / b.count, observed: b.observed / b.count,
    })),
  };
}

/* ── v2 証拠表（evidence-table.v2.json）検証・読み込み ───────── */

export const EVIDENCE_TABLE_V2_SCHEMA = 'hex.pinpoint.evidence-table.v2';
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const REQUIRED_V2_FAMILIES = Object.freeze(Object.values(FAMILY));
const ALLOWED_V2_FAMILIES = new Set(REQUIRED_V2_FAMILIES);
const ALLOWED_V2_KINDS = new Set(['verified', 'fact', 'inference']);
const VALIDATED_V2_TABLES = new WeakSet();
export const isValidatedEvidenceTableV2 = table => VALIDATED_V2_TABLES.has(table);

/**
 * L8 `tools/pinpoint/fit-evidence.mjs` が出力した v2 証拠表オブジェクトを検証する。
 * スキーマ・SHA256 形式・lrTable の権限整合・familyCaps・calibrationCurve の単調性を検査。
 *
 * @param {any} tableObj
 * @returns {{ ok: boolean, errors: Array<string> }}
 */
export function validateEvidenceTableV2(tableObj) {
  const errors = [];
  if (!tableObj || typeof tableObj !== 'object' || Array.isArray(tableObj)) {
    return { ok: false, errors: ['table-not-object'] };
  }
  if (tableObj.schemaVersion !== EVIDENCE_TABLE_V2_SCHEMA) {
    errors.push('invalid-schema-version');
  }
  if (typeof tableObj.corpusSha256 !== 'string' || !SHA256_HEX_RE.test(tableObj.corpusSha256)) {
    errors.push('invalid-corpus-sha256');
  }
  if (typeof tableObj.tableSha256 !== 'string' || !SHA256_HEX_RE.test(tableObj.tableSha256)) {
    errors.push('invalid-table-sha256');
  }
  if (tableObj.contentSha256 !== undefined
    && (typeof tableObj.contentSha256 !== 'string' || !SHA256_HEX_RE.test(tableObj.contentSha256))) {
    errors.push('invalid-content-sha256');
  }

  // lrTable validation
  if (!tableObj.lrTable || typeof tableObj.lrTable !== 'object' || Array.isArray(tableObj.lrTable)) {
    errors.push('invalid-lr-table');
  } else {
    const keys = Object.keys(tableObj.lrTable);
    if (!keys.length) errors.push('empty-lr-table');
    for (const code of keys) {
      const entry = tableObj.lrTable[code];
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        errors.push(`invalid-lr-entry:${code}`);
        continue;
      }
      if (typeof entry.lr !== 'number' || !Number.isFinite(entry.lr) || entry.lr <= 0 || entry.lr > 1e6) {
        errors.push(`invalid-lr-value:${code}`);
      }
      if (typeof entry.family !== 'string' || !ALLOWED_V2_FAMILIES.has(entry.family)) {
        errors.push(`invalid-lr-family:${code}`);
      }
      if (typeof entry.kind !== 'string' || !ALLOWED_V2_KINDS.has(entry.kind)) {
        errors.push(`invalid-lr-kind:${code}`);
      }
      if (typeof entry.id !== 'boolean') {
        errors.push(`invalid-lr-id:${code}`);
      }
      if (Object.hasOwn(EVIDENCE, code)) {
        const reg = EVIDENCE[code];
        if (entry.family !== reg.family || entry.kind !== reg.kind || entry.id !== Boolean(reg.id)) {
          errors.push(`authority-mismatch:${code}`);
        }
      }
    }
  }

  // familyCaps validation
  if (!tableObj.familyCaps || typeof tableObj.familyCaps !== 'object' || Array.isArray(tableObj.familyCaps)) {
    errors.push('invalid-family-caps');
  } else {
    for (const fam of REQUIRED_V2_FAMILIES) {
      const cap = tableObj.familyCaps[fam];
      if (typeof cap !== 'number' || !Number.isFinite(cap) || cap <= 1) {
        errors.push(`invalid-family-cap:${fam}`);
      }
    }
  }

  // calibrationCurve validation (at least 2 points, within [0,1], monotone non-decreasing)
  if (!Array.isArray(tableObj.calibrationCurve) || tableObj.calibrationCurve.length < 2) {
    errors.push('invalid-calibration-curve');
  } else {
    let prevScore = -Infinity;
    let prevObs = -Infinity;
    for (let i = 0; i < tableObj.calibrationCurve.length; i++) {
      const pt = tableObj.calibrationCurve[i];
      if (!pt || typeof pt !== 'object'
        || typeof pt.score !== 'number' || !Number.isFinite(pt.score) || pt.score < 0 || pt.score > 1
        || typeof pt.observed !== 'number' || !Number.isFinite(pt.observed) || pt.observed < 0 || pt.observed > 1) {
        errors.push(`invalid-calibration-point:${i}`);
        continue;
      }
      if (pt.score + 1e-12 < prevScore) errors.push(`non-sorted-calibration-score:${i}`);
      if (pt.observed + 1e-12 < prevObs) errors.push(`non-monotone-calibration-observed:${i}`);
      prevScore = pt.score;
      prevObs = pt.observed;
    }
  }

  return { ok: errors.length === 0, errors };
}

/**
 * v2 証拠表オブジェクトを検証して immutable な実行時ハンドルとして読み込む。
 * 検証に失敗した場合は TypeError を投げる（fail-closed）。
 *
 * @param {any} tableObj
 * @returns {object}
 */
export function loadEvidenceTableV2(tableObj) {
  if (tableObj && typeof tableObj === 'object' && VALIDATED_V2_TABLES.has(tableObj)) {
    return tableObj;
  }
  const check = validateEvidenceTableV2(tableObj);
  if (!check.ok) {
    throw new TypeError(`invalid-evidence-table-v2:${check.errors.join(',')}`);
  }
  const lrTable = {};
  for (const [code, entry] of Object.entries(tableObj.lrTable)) {
    lrTable[code] = {
      lr: entry.lr,
      family: entry.family,
      kind: entry.kind,
      id: entry.id,
    };
  }
  const familyCaps = {};
  const familyLogCaps = {};
  for (const fam of REQUIRED_V2_FAMILIES) {
    familyCaps[fam] = tableObj.familyCaps[fam];
    familyLogCaps[fam] = LN(tableObj.familyCaps[fam]);
  }
  const calibrationCurve = tableObj.calibrationCurve.map((pt) => ({
    score: pt.score,
    observed: pt.observed,
    ...(Number.isSafeInteger(pt.n) ? { n: pt.n } : {}),
    ...(typeof pt.fromScore === 'number' && Number.isFinite(pt.fromScore) ? { fromScore: pt.fromScore } : {}),
    ...(typeof pt.toScore === 'number' && Number.isFinite(pt.toScore) ? { toScore: pt.toScore } : {}),
  }));
  const loaded = deepFreeze({
    schemaVersion: tableObj.schemaVersion,
    corpusSha256: tableObj.corpusSha256,
    tableSha256: tableObj.tableSha256,
    contentSha256: tableObj.contentSha256 || null,
    lrTable,
    familyCaps,
    familyLogCaps,
    calibrationCurve,
    leaveOneBinaryOutMetrics: tableObj.leaveOneBinaryOutMetrics || null,
  });
  VALIDATED_V2_TABLES.add(loaded);
  return loaded;
}

function resolveEvidenceTableV2(tableObj) {
  if (!tableObj || typeof tableObj !== 'object') return null;
  if (VALIDATED_V2_TABLES.has(tableObj)) return tableObj;
  try {
    return loadEvidenceTableV2(tableObj);
  } catch {
    return null;
  }
}

/**
 * Shared correlated-evidence pooling helper (production + training parity).
 * Positive items sharing the same observation provenance (`detail.sourceKey`)
 * or correlation group keep only the strongest positive log-odds contribution;
 * counter-evidence (lr < 1) is always preserved without suppression.
 */
export const CORRELATED_EVIDENCE_GROUPS = Object.freeze({
  'call-graph-edge': Object.freeze(['fn-callee-match', 'fn-callee-candidate', 'fn-caller-match', 'fn-va-locality-core', 'fn-caller-write-target']),
});

const CODE_TO_CORRELATED_GROUP = (() => {
  const m = new Map();
  for (const [grp, codes] of Object.entries(CORRELATED_EVIDENCE_GROUPS)) {
    for (const c of codes) m.set(c, grp);
  }
  return m;
})();

export function poolCorrelatedEvidence(items = [], { groupOfCode = (code) => CODE_TO_CORRELATED_GROUP.get(code) || null, maxSingleLr = 200 } = {}) {
  const bestByKey = new Map();
  const preserved = [];
  const wrapPreservingProvenance = (it, lr) => {
    if (lr === it.lr || !FACTORY_PROVENANCE.has(it)) return it;
    return evidence(it.code, it.strength, it.detail, lr);
  };
  for (const it of items || []) {
    if (!it || typeof it !== 'object') continue;
    const rawLr = typeof it.lr === 'number' && Number.isFinite(it.lr) ? it.lr : 1;
    const lr = rawLr > 1 ? Math.min(rawLr, maxSingleLr) : rawLr;
    const outItem = wrapPreservingProvenance(it, lr);
    if (lr <= 1) {
      preserved.push(outItem);
      continue;
    }
    const provKey = typeof it.detail?.sourceKey === 'string' && it.detail.sourceKey
      ? `src:${it.detail.sourceKey}`
      : (typeof groupOfCode === 'function' ? groupOfCode(it.code) : null);
    if (!provKey) {
      preserved.push(outItem);
      continue;
    }
    const prev = bestByKey.get(provKey);
    if (!prev || lr > prev.lr) bestByKey.set(provKey, { lr, item: outItem });
  }
  return preserved.concat([...bestByKey.values()].map((x) => x.item));
}

// Preserve the factory boundary when serializing for the automatic engine.
// Caller-owned family, kind, identifying flags and likelihoods are untrusted.
export function automaticEvidenceInputs(items, opts) {
  const table = resolveEvidenceTableV2(opts.evidenceTable);
  const rows = [];
  for (const x of items || []) {
    if (!x?.code) continue;
    const provenance = FACTORY_PROVENANCE.get(x);
    if (!provenance) throw new TypeError(`raw-evidence-item-rejected:${x.code}`);
    if (!Object.is(provenance.code, x.code)) throw new TypeError('evidence-code-mutated');
    const { code, explicitLr, producer } = provenance;
    const registry = producer === ADAPTER_EVIDENCE_FACTORY ? ADAPTER_EVIDENCE : EVIDENCE;
    const info = Object.hasOwn(registry, code) ? registry[code] : null;
    const tableLr = table && Object.hasOwn(table.lrTable, code) ? table.lrTable[code].lr : undefined;
    const family = info?.family ?? FAMILY.CONTEXT;
    const requestedCap = typeof opts.familyCaps === 'object' && opts.familyCaps !== null &&
      Object.prototype.propertyIsEnumerable.call(opts.familyCaps, family) ? opts.familyCaps[family] : undefined;
    rows.push({ code, lr: provenance.lr, explicitLr, staticFactory: producer === STATIC_EVIDENCE_FACTORY,
      tableLr, requestedCap, tableCap: table?.familyCaps?.[family], family, kind: info?.kind ?? 'inference', id: !!info?.id, detail: x.detail || null,
      strength: x.strength ?? 1, group: canonicalRegisteredGroup(code), correlated: CODE_TO_CORRELATED_GROUP.get(code),
      cap: FAMILY_CAP[family] });
  }
  return { rows, curve: opts.calibration === undefined ? table?.calibrationCurve : opts.calibration };
}

export const manualEvidence = Object.freeze({
  fuse, decide, explain,
  stars: (fusion, verdict) => starsOf(fusion.probability, verdict),
  score: fusion => Math.round(fusion.logOdds * 100) / 100,
  // 持ち主不明の場所は 0.35 として並べる (REG-LOCATION-OBJECT)。
  order: (rows) => {
    const odds = (r) => r.objectUnknown ? Math.min(r.fusion.logOdds, UNKNOWN_OBJECT_ODDS) : r.fusion.logOdds;
    return rows.sort((a, b) => odds(b) - odds(a) || b.fusion.logOdds - a.fusion.logOdds);
  },
});
