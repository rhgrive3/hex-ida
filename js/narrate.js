/*
 * Semantic Model を人間の言葉にする層。
 *
 * blocks.js は「事実」しか作らない。ここはそれを読み上げるだけで、
 * 新しい推測はしない（根拠のない断定を混ぜ込まないため、境界をはっきり分ける）。
 *
 * 方針:
 *   - レジスタ名・命令名を主語にしない。「x1 に入れる」ではなく「渡す値を用意する」。
 *   - API 名を覚えさせない。「memcpy」ではなく「データを別の場所へコピーする処理」。
 *   - 分からないものは「分かりません」と言う。埋めない。
 */
import { pick } from './i18n.js';
import { ROLE, levelOf } from './blocks.js';
import { goalById } from './goals.js';
import { shortName } from './rtti.js';
import { evidenceExcerpt } from './format.js';

/* ── 役割の見出し ──────────────────────────────────────────── */

const ROLE_LABEL = {
  [ROLE.FUNCTION_ENTRY]: ['関数の開始', 'Function entry'],
  [ROLE.REGISTER_SETUP]: ['値を用意する', 'Set up values'],
  [ROLE.ARGUMENT_PREPARATION]: ['渡すデータを準備', 'Prepare arguments'],
  [ROLE.MEMORY_READ]: ['値を読み取る', 'Read from memory'],
  [ROLE.MEMORY_WRITE]: ['値を書き込む', 'Write to memory'],
  [ROLE.ADDRESS_CALCULATION]: ['データの場所を求める', 'Work out an address'],
  [ROLE.VALUE_CALCULATION]: ['計算する', 'Compute a value'],
  [ROLE.CONDITION_CHECK]: ['条件を確認', 'Check a condition'],
  [ROLE.BRANCH]: ['別の処理へ移る', 'Jump elsewhere'],
  [ROLE.LOOP]: ['繰り返す', 'Loop'],
  [ROLE.FUNCTION_CALL]: ['ほかの処理を呼び出す', 'Call another routine'],
  [ROLE.RETURN_VALUE]: ['結果を確認', 'Check the result'],
  [ROLE.ERROR_HANDLING]: ['異常時の処理', 'Error handling'],
  [ROLE.CLEANUP]: ['後片付け', 'Clean up'],
  [ROLE.FUNCTION_EXIT]: ['関数の終了', 'Return to the caller'],
  [ROLE.UNKNOWN]: ['解析できませんでした', 'Could not be analysed'],
};

export function roleLabel(role) {
  const e = (typeof role === "string" && Object.hasOwn(ROLE_LABEL, role) ? ROLE_LABEL[role] : null) || ROLE_LABEL[ROLE.UNKNOWN];
  return pick(e[0], e[1]);
}

/** 一覧に出す短いラベル（〔〕付き）。 */
export function roleTag(role) {
  return pick('〔' + roleLabel(role) + '〕', '[' + roleLabel(role) + ']');
}

/* ── API の言い換え ────────────────────────────────────────── */

/*
 * 「その API が何をするか」を、名前を出さずに言う。
 *   short … 見出し（▼ の右に出る）
 *   long  … 1 文の説明
 */
const API_PHRASE = {
  memcpy: [['データをコピー', 'Copy data'],
    ['データを別の場所へコピーする処理です。', 'Copies a block of data to another place.']],
  memset: [['データを埋める', 'Fill data'],
    ['決まった値でメモリを埋める処理です。', 'Fills a block of memory with one value.']],
  malloc: [['置き場所を確保', 'Reserve memory'],
    ['新しいデータの置き場所を確保する処理です。', 'Reserves a new block of memory.']],
  realloc: [['置き場所を作り直す', 'Resize memory'],
    ['確保済みの置き場所を、大きさを変えて取り直す処理です。', 'Resizes an existing block of memory.']],
  free: [['置き場所を返す', 'Release memory'],
    ['使い終わった置き場所を返す処理です。', 'Releases a block of memory that is no longer needed.']],
  memcmp: [['データを見比べる', 'Compare data'],
    ['2 つのデータが同じかどうかを見比べる処理です。', 'Compares two blocks of data.']],
  strlen: [['文字数を数える', 'Measure text'],
    ['文字列の長さを数える処理です。', 'Measures the length of a piece of text.']],
  strcmp: [['文字列を見比べる', 'Compare text'],
    ['2 つの文字列が一致するかどうかを比較する処理です。パスワードや認証トークンの照合にもよく使われます。',
      'Compares two pieces of text — often how a password or token check is done.']],
  strcpy: [['文字列をコピー', 'Copy text'],
    ['文字列を別の場所へ写す処理です。', 'Copies a piece of text somewhere else.']],
  strcat: [['文字列をつなぐ', 'Append text'],
    ['文字列のうしろに別の文字列をつなげる処理です。', 'Appends one piece of text to another.']],
  sprintf: [['文言を組み立てる', 'Build text'],
    ['ひな形に値を差し込んで、文言を組み立てる処理です。', 'Builds a piece of text from a template and values.']],
  strstr: [['文字列を探す', 'Search text'],
    ['文字列の中から目的の部分を探す処理です。', 'Looks for one piece of text inside another.']],
  atoi: [['文字を数値にする', 'Parse a number'],
    ['文字で書かれた数を、計算できる数値に変える処理です。', 'Converts text into a number.']],
  log: [['記録を残す', 'Write a log'],
    ['動作の記録（ログ）を出す処理です。', 'Writes a diagnostic log line.']],
  geometry: [['位置や大きさを確認', 'Read geometry'],
    ['画面上の位置や大きさを読み取る処理です。', 'Reads a view or rectangle geometry value.']],
  objc_msgSend: [['オブジェクトに依頼', 'Send a message'],
    ['ある「もの」に対して、名前を指定して仕事を頼む処理です。iOS アプリの動作はほとんどこの形で書かれています。',
      'Asks an object to perform a named operation — the backbone of iOS apps.']],
  objc_retain: [['参照カウントを管理', 'Adjust ownership'],
    ['そのデータを今いくつの場所が使っているかを数え直す処理です。使う人がいなくなると自動的に片付きます。',
      'Adjusts the reference count that decides when an object is freed.']],
  objc_alloc: [['新しいものを作る', 'Create an object'],
    ['新しいオブジェクト（データのかたまり）を作る処理です。', 'Creates a new object.']],
  reflect: [['名前からクラスを引く', 'Look a class up by name'],
    ['クラスやメソッドを、名前の文字列から実行時に引く処理です。難読化されたコードや、動的に組み立てる処理でよく使われます。',
      'Looks up a class or method from a name string at run time.']],
  objc_weak: [['弱参照を操作', 'Handle a weak reference'],
    ['相手がいなくなったら自動的に空になる参照を、読み書きする処理です。持ち主にはなりません。',
      'Reads or writes a weak reference — one that empties itself when the object goes away.']],
  objc_runtime: [['Objective-C ランタイム', 'Objective-C plumbing'],
    ['クラスの取得や排他制御など、Objective-C ランタイムが自動的に挿入する処理です。アプリ固有のロジックではありません。',
      'Runtime plumbing inserted by Objective-C itself, not app logic.']],
  swift_runtime: [['Swift ランタイム', 'Swift plumbing'],
    ['型の照合やメモリの排他制御など、Swift ランタイムが自動的に挿入する処理です。アプリ固有のロジックではありません。',
      'Runtime plumbing inserted by Swift itself, not app logic.']],
  cxx_runtime: [['C++ ランタイム', 'C++ plumbing'],
    ['例外処理や後処理の登録など、C++ ランタイムが自動的に挿入する処理です。アプリ固有のロジックではありません。',
      'Runtime plumbing inserted by C++ itself, not app logic.']],
  cxx_string: [['文字列操作（C++）', 'C++ string work'],
    ['C++ の標準の文字列（std::string）を作る・つなぐ・比べる処理です。',
      'Creates, joins or compares a C++ standard string.']],
  cxx_container: [['コンテナ操作（C++）', 'C++ container work'],
    ['C++ の配列や辞書（vector・map など）を操作する処理です。アプリの主要なデータがここに保持されることがあります。',
      'Works on a C++ container such as vector or map.']],
  cxx_std: [['C++ 標準ライブラリ', 'C++ standard library'],
    ['C++ の標準ライブラリの処理です。', 'A call into the C++ standard library.']],
  swift_string: [['文字列操作（Swift）', 'Swift string work'],
    ['Swift の文字列を作る・つなぐ・比べる処理です。', 'Creates, joins or compares a Swift string.']],
  swift_hash: [['ハッシュを計算する', 'Compute a hash'],
    ['辞書や集合で使うための値を、決まった手順で数に変える処理です。',
      'Turns a value into a number for use in a dictionary or set.']],
  swift_collection: [['コンテナ操作（Swift）', 'Swift collection work'],
    ['Swift の配列や辞書を操作する処理です。', 'Works on a Swift array or dictionary.']],
  swift_mangled: [['Swift の処理', 'Swift code'],
    ['Swift で書かれたライブラリの処理です。名前は名前装飾（マングリング）されたまま残っています。',
      'A call into Swift library code; the name is still in its mangled form.']],
  swift_stdlib: [['Swift 標準ライブラリ', 'Swift standard library'],
    ['Swift の標準ライブラリの処理です。', 'A call into the Swift standard library.']],
  swift_object: [['参照カウントを管理', 'Adjust ownership'],
    ['Swift のデータの持ち主を数え直す処理です。', 'Adjusts a Swift object’s reference count.']],
  file: [['ファイルを扱う', 'Work with a file'],
    ['ファイルを開く・読む・書くといった処理です。', 'Opens, reads or writes a file.']],
  filemanager: [['ファイルを扱う', 'Work with a file'],
    ['端末の中のファイルを読み書きする処理です。', 'Reads or writes files on the device.']],
  network: [['通信する', 'Talk to the network'],
    ['ネットワーク経由でデータを送受信する処理です。', 'Sends or receives data over the network.']],
  httpapi: [['通信する', 'Talk to a server'],
    ['サーバーと通信する処理です。アプリが外へ何を送っているかの手がかりになります。',
      'Communicates with a server — a good place to look for what the app sends out.']],
  crypto: [['暗号の計算', 'Cryptographic work'],
    ['暗号化やハッシュ計算をする処理です。', 'Performs encryption or hashing.']],
  keychain: [['秘密の保管庫を使う', 'Use the secure store'],
    ['パスワードなどを安全にしまう場所を読み書きする処理です。', 'Reads or writes the device’s secure credential store.']],
  random: [['乱数を生成', 'Generate randomness'],
    ['予測できない数を作る処理です。', 'Generates an unpredictable number.']],
  prefs: [['設定を読み書き', 'Read or write settings'],
    ['アプリの設定を保存したり読み出したりする処理です。', 'Stores or loads an app setting.']],
  database: [['データベースを使う', 'Use the database'],
    ['端末の中のデータベースを読み書きする処理です。', 'Reads or writes the on-device database.']],
  ui: [['画面を扱う', 'Work with the screen'],
    ['画面の表示に関わる処理です。', 'Deals with what is shown on screen.']],
  concurrency: [['並行して動かす', 'Run concurrently'],
    ['別の流れで同時に処理を進めるための処理です。', 'Starts or coordinates concurrent work.']],
  time: [['時刻を調べる', 'Read the clock'],
    ['今の時刻や経過時間を調べる処理です。', 'Reads the current time.']],
  dylink: [['部品を後から読み込む', 'Load code at runtime'],
    ['実行中に外部の部品を読み込む処理です。', 'Loads external code while running.']],
  antidebug: [['解析されていないか調べる', 'Check for analysis'],
    ['自分が解析されていないかを調べている可能性のある処理です。',
      'May be checking whether the app is being analysed.']],
  abort: [['異常として止める', 'Abort'],
    ['異常が起きたとして、処理を打ち切る処理です。', 'Gives up and terminates on an error.']],
  errorobj: [['エラー情報を作る', 'Build an error'],
    ['エラーの内容を表すデータを作る処理です。', 'Builds an object describing an error.']],
};

export function apiShort(id) {
  const e = typeof id === "string" && Object.hasOwn(API_PHRASE, id) ? API_PHRASE[id] : null;
  return e ? pick(e[0][0], e[0][1]) : null;
}

export function apiLong(id) {
  const e = typeof id === "string" && Object.hasOwn(API_PHRASE, id) ? API_PHRASE[id] : null;
  return e ? pick(e[1][0], e[1][1]) : null;
}

/* 引数の意味 */
const ARG_LABEL = {
  dst: ['コピー先', 'destination'], src: ['コピー元', 'source'], size: ['バイト数', 'size'],
  fill: ['埋める値', 'fill value'], ptr: ['対象のデータ', 'the block'], a: ['1 つ目', 'first'],
  b: ['2 つ目', 'second'], str: ['対象の文字列', 'the text'], needle: ['探す文字列', 'what to look for'],
  format: ['ひな形の文言', 'the template'], receiver: ['相手', 'the receiver'],
  selector: ['頼む内容', 'the operation'], object: ['対象', 'the object'], class: ['種類', 'the class'],
  path: ['場所', 'the path'], handle: ['接続', 'the connection'], request: ['依頼の内容', 'the request'],
  query: ['問い合わせ内容', 'the query'], key: ['名前', 'the key'], name: ['名前', 'the name'],
};

function argLabel(role) {
  const e = typeof role === "string" && Object.hasOwn(ARG_LABEL, role) ? ARG_LABEL[role] : null;
  return e ? pick(e[0], e[1]) : null;
}

const RET_LABEL = {
  heap: ['確保されたメモリ', 'the memory that was reserved'],
  length: ['長さ', 'the length'],
  diff: ['比較の結果（0 なら同じ）', 'the comparison result (0 means equal)'],
  ptr: ['見つかった場所', 'the position that was found'],
  number: ['数値', 'a number'],
  object: ['作られたオブジェクト', 'the object'],
  handle: ['扱うための番号', 'a handle'],
  status: ['成功したかどうか', 'whether it succeeded'],
};

/* ── 値の言い換え（Phase 6） ───────────────────────────────── */

/**
 * 「そのレジスタが今なにを持っていそうか」を日本語にする。
 * 根拠がなければ必ず「分からない」と言う。
 */
export function describeValue(v) {
  if (!v) return pick('不明な値', 'an unknown value');
  switch (v.kind) {
    case 'imm':
      return v.value != null
        ? pick(v.value + ' という数値', 'the number ' + v.value)
        : pick('数値', 'a number');
    case 'arg':
      return v.index != null
        ? pick((v.index + 1) + ' 番目の引数（呼び出し元から渡された値）',
          'argument ' + (v.index + 1) + ' from the caller')
        : pick('呼び出し元から渡された値', 'an argument from the caller');
    case 'string':
      return v.viaPointer
        ? pick('「' + trim(v.text) + '」という名前', 'the name “' + trim(v.text) + '”')
        : pick('「' + trim(v.text) + '」という文字列の場所', 'the text “' + trim(v.text) + '”');
    case 'address':
      return v.partial
        ? pick('アドレスの上半分（次の行と組で完成します）', 'the top half of an address (completed by the next line)')
        : (v.addr != null
          ? pick('0x' + v.addr.toString(16).toUpperCase() + ' に置かれたデータの場所',
            'data at 0x' + v.addr.toString(16).toUpperCase())
          : pick('データの場所', 'a data address'));
    case 'loaded':
      return v.addr != null
        ? pick('0x' + v.addr.toString(16).toUpperCase() + ' から読み出した値',
          'a value read from 0x' + v.addr.toString(16).toUpperCase())
        : pick('メモリから読み出した値', 'a value read from memory');
    case 'callResult': {
      const api = v.call && v.call.api ? v.call.api : null;
      if (api && typeof api.ret === "string" && Object.hasOwn(RET_LABEL, api.ret) && RET_LABEL[api.ret]) {
        return pick(RET_LABEL[api.ret][0], RET_LABEL[api.ret][1]);
      }
      if (v.call && v.call.name) {
        return pick('直前に呼んだ処理の結果', 'the result of the call just above');
      }
      return pick('直前の呼び出しの結果', 'the result of the previous call');
    }
    case 'computed':
      return pick('計算して作られた値', 'a computed value');
    default:
      return pick('不明な値', 'an unknown value');
  }
}

function trim(s, n = 40) {
  const t = String(s || '').replace(/\s+/g, ' ');
  return t.length > n ? t.slice(0, n) + '…' : t;
}

/* ── 確からしさ ────────────────────────────────────────────── */

const LEVEL_WORD = {
  confirmed: ['確実（バイナリから直接読み取れます）', 'confirmed — read directly from the binary'],
  high: ['ほぼ確実', 'high confidence'],
  inferred: ['推測', 'inferred'],
  unknown: ['情報不足', 'not enough information'],
};

export function confidenceText(score) {
  const lv = levelOf(score);
  const w = LEVEL_WORD[lv];
  return pick('確度 ' + Math.round(score * 100) + '%（' + w[0] + '）',
    Math.round(score * 100) + '% — ' + w[1]);
}

export function levelWord(score) {
  const w = LEVEL_WORD[levelOf(score)];
  return pick(w[0], w[1]);
}

/* ── 根拠 ──────────────────────────────────────────────────── */

export function evidenceText(e) {
  if (!e) return '';
  const d = e.detail || {};
  switch (e.code) {
    case 'api':
      return pick('「' + short(apiShort(d.api)) + '」にあたる処理を呼んでいる', 'calls a routine that ' + (apiShort(d.api) || ''));
    case 'call-named':
      return pick('名前の分かる処理「' + trim(shortName(d.name), 40) + '」を呼んでいる', 'calls the named routine “' + trim(shortName(d.name), 40) + '”');
    case 'call-unknown':
      return pick('名前の分からない処理を呼んでいる', 'calls a routine with no name information');
    case 'call-indirect':
      return pick('行き先が実行時に決まる呼び出しがある' + (d.n ? '（' + d.n + ' か所）' : ''),
        'has ' + (d.n || 1) + ' call(s) whose target is decided at run time');
    case 'string':
      return pick('文字列「' + trim(d.text) + '」を参照している', 'references the text “' + trim(d.text) + '”');
    case 'address':
      return d.addr != null
        ? pick('0x' + d.addr.toString(16).toUpperCase() + ' のデータを指している',
          'points at data at 0x' + d.addr.toString(16).toUpperCase())
        : pick('あるデータを指している', 'points at data');
    case 'imm':
      return d.value != null
        ? pick('定数 ' + d.value + ' を使っている', 'uses the constant ' + d.value)
        : pick('定数を使っている', 'uses a constant');
    case 'branch':
      return d.conditional
        ? pick('条件によって進む先が分かれている', 'branches depending on a condition')
        : pick('別の場所へ進んでいる', 'jumps elsewhere');
    case 'backedge':
      return pick('前の行へ戻る分岐があります' + (d.n ? '（' + d.n + ' か所）' : '') + '（ループの可能性）',
        'branches backwards — a loop');
    case 'retval':
      return pick('直前の呼び出しの結果をすぐ調べている', 'inspects the result of the call just above');
    case 'argreg':
      return pick('呼び出し元から渡された入力値を使っている', 'reads an input value passed by the caller');
    case 'pcrel': case 'adrp-add':
      return pick('2 行組でデータの場所を組み立てている', 'builds an address from an instruction pair');
    case 'load':
      return pick('メモリから値を読み出している', 'reads a value from memory');
    case 'stack-save': case 'stack-reload':
      return pick('スタック（一時領域）に値を退避し、あとで読み戻している', 'saves a value on the stack and reloads it');
    case 'copy':
      return pick(plainRegName(d.from) + 'の値を' + plainRegName(d.to) + 'へ移している', 'passes ' + plainRegName(d.from) + ' to ' + plainRegName(d.to));
    case 'compute':
      return pick('計算をしている', 'performs a computation');
    case 'undecodable':
      return pick('命令として読めない 4 バイトが混ざっている', 'contains 4 bytes that are not a valid instruction');
    case 'leaf':
      return pick('ほかの処理をひとつも呼んでいない', 'calls nothing else');
    case 'instructions':
      return pick('命令が ' + (d.n ?? 0) + ' 個並んでいる', (d.n ?? 0) + ' instructions in a row');
    default:
      return '';
  }
}

function short(s) { return s || pick('不明', 'unknown'); }

/* ── Semantic Block の説明（Phase 4 / 5） ──────────────────── */

/** 一覧・ビューアに出す短い見出し。 */
export function blockTitle(block) {
  if (!block) return '';
  // メソッド名まで分かっているなら、それがいちばん知りたいこと
  if (block.facts && block.facts.selector) {
    return pick('「' + block.facts.selector + '」を呼ぶ', 'Call “' + block.facts.selector + '”');
  }
  if (block.facts && block.facts.api) {
    const s = apiShort(block.facts.api.id);
    if (s) return s;
  }
  if (block.role === ROLE.FUNCTION_CALL && block.calls.length && !block.calls[0].name) {
    return pick('名前の分からない処理を呼ぶ', 'Call an unnamed routine');
  }
  return roleLabel(block.role);
}

/**
 * 一覧の見出し。役割と題が同じときは繰り返さない。
 * 例: 「〔関数の開始〕」 / 「〔ほかの処理を呼び出す〕 データをコピー」
 */
export function blockHeading(block) {
  const tag = roleTag(block.role);
  const title = blockTitle(block);
  return title && title !== roleLabel(block.role) ? tag + ' ' + title : tag;
}

/** 流れの 1 ステップとして並べる、さらに短い言い方。 */
export function stepLabel(block) {
  if (!block) return '';
  if (block.facts && block.facts.selector) {
    return pick('「' + block.facts.selector + '」を呼ぶ', '“' + block.facts.selector + '”');
  }
  if (block.facts && block.facts.api) {
    const s = apiShort(block.facts.api.id);
    if (s) return s;
  }
  switch (block.role) {
    case ROLE.FUNCTION_ENTRY: return pick('処理を始める', 'start');
    case ROLE.MEMORY_READ: return pick('データを取得', 'read data');
    case ROLE.MEMORY_WRITE: return pick('データを保存', 'store data');
    case ROLE.CONDITION_CHECK: return pick('条件を確認', 'check a condition');
    case ROLE.RETURN_VALUE: return pick('結果を確認', 'check the result');
    case ROLE.FUNCTION_CALL: return pick('別の処理を呼ぶ', 'call something');
    case ROLE.LOOP: return pick('繰り返す', 'repeat');
    case ROLE.BRANCH: return pick('次の処理へ移る', 'move on');
    case ROLE.ERROR_HANDLING: return pick('異常時の処理', 'handle an error');
    case ROLE.CLEANUP: return pick('後片付け', 'clean up');
    case ROLE.FUNCTION_EXIT: return pick('呼び出し元へ戻る', 'return');
    case ROLE.ADDRESS_CALCULATION: return pick('データの場所を求める', 'locate data');
    case ROLE.VALUE_CALCULATION: return pick('計算する', 'compute');
    case ROLE.ARGUMENT_PREPARATION: return pick('渡すデータを準備', 'prepare data');
    case ROLE.REGISTER_SETUP: return pick('値を用意する', 'set up values');
    default: return pick('内容を特定できない処理', 'an unidentified step');
  }
}

/**
 * ブロック 1 つぶんの説明文（複数行）。
 * 「命令が何をするか」ではなく「処理として何が起きるか」を書く。
 */
export function blockSummary(block, model) {
  const lines = [];
  if (!block) return lines;
  const n = block.instructions.length;

  switch (block.role) {
    case ROLE.FUNCTION_ENTRY:
      lines.push(pick(
        '関数の開始処理です。呼び出し元へ戻るための戻り先アドレスを退避し、この関数が使うスタック領域を確保しています。',
        'The start of the routine: it records the way back to the caller and sets aside its own work area.'));
      break;
    case ROLE.FUNCTION_CALL: {
      const api = block.facts.api;
      const call = block.facts.apiCall || block.calls[0];
      if (api) {
        if (block.facts.selector) {
          lines.push(pick(
            'ある「もの」に対して「' + block.facts.selector + '」という仕事を頼んでいます。',
            'Asks an object to perform “' + block.facts.selector + '”.'));
        } else {
          lines.push(apiLong(api.id));
        }
        const prep = n > (call ? 1 : 0);
        if (prep) {
          lines.push(pick(
            'その処理に渡すデータを用意してから実行しています。',
            'Here it prepares the data to hand over, then runs it.'));
        }
        lines.push(...describeArgs(call));
      } else if (call && call.name) {
        const displayCall = trim(shortName(call.name), 48);
        lines.push(pick(
          '「' + displayCall + '」という名前の処理を呼び出しています。この名前が何をするものかは、このツールにはまだ情報がありません。',
          'Calls a routine named “' + displayCall + '”. This tool has no description for that name yet.'));
      } else if (call && call.indirect) {
        lines.push(pick(
          '呼び出し先が実行時に決まる呼び出しです。どこへ行くかは、動かしてみないと分かりません。',
          'The call target is decided while the app runs, so it cannot be resolved here.'));
      } else {
        lines.push(pick(
          '別の処理を呼び出しています。呼び出し先に名前の情報が残っていないため、何をするかは特定できません。',
          'Calls another routine, but there is no name information for the target.'));
      }
      break;
    }
    case ROLE.ARGUMENT_PREPARATION:
      lines.push(pick(
        'このあとの処理に渡す値を、決められた置き場所に並べています。',
        'Places the values that the next routine will receive into the agreed slots.'));
      lines.push(...describeInputs(block));
      break;
    case ROLE.MEMORY_READ:
      lines.push(pick(
        'メモリに置かれているデータを読み出しています。',
        'Reads data that is sitting in memory.'));
      if (block.facts.stack) {
        lines.push(pick(
          '読み出し先はこの関数自身のスタック領域であり、先に保存した値を取り出しています。',
          'It is reading from its own work area — a value it put there earlier.'));
      }
      lines.push(...describeRefs(block));
      break;
    case ROLE.MEMORY_WRITE:
      lines.push(pick(
        '値をメモリへ書き込んで残しています。',
        'Writes a value into memory.'));
      if (block.facts.stack) {
        lines.push(pick(
          '書き込み先はこの関数自身のスタック領域です。後で使用する値を保存しています。',
          'The destination is its own work area — a value it will use again later.'));
      }
      break;
    case ROLE.ADDRESS_CALCULATION:
      lines.push(pick(
        'プログラム内に配置されたデータのアドレスを求めています。ARM64 ではこの 2 命令の組で 1 つのアドレスを構成します。',
        'Works out where a piece of data lives. On ARM64 an address is built from a pair of instructions.'));
      lines.push(...describeRefs(block));
      break;
    case ROLE.CONDITION_CHECK:
      lines.push(pick(
        '2 つの値を見比べて、次にどちらへ進むかを決めています。',
        'Compares two values to decide which way to go next.'));
      if (block.branch) {
        lines.push(pick(
          '条件に合えば別の場所へ、合わなければそのまま次の行へ進みます。',
          'If the condition holds it jumps; otherwise it carries straight on.'));
      }
      break;
    case ROLE.RETURN_VALUE: {
      const c = block.facts.checkedCall;
      const what = c && c.api && c.api.ret && RET_LABEL[c.api.ret]
        ? pick(RET_LABEL[c.api.ret][0], RET_LABEL[c.api.ret][1])
        : pick('直前の処理の結果', 'the result of the previous step');
      lines.push(pick(
        what + 'を調べて、成功したときと失敗したときで進む先を変えています。',
        'Inspects ' + what + ' and takes a different path depending on it.'));
      break;
    }
    case ROLE.LOOP:
      lines.push(pick(
        '前の行へ戻っています。同じ処理を条件が変わるまで繰り返す部分です。',
        'Jumps backwards — this is where the same work repeats until a condition changes.'));
      break;
    case ROLE.BRANCH:
      lines.push(pick(
        '続きの処理へ移っています。', 'Moves on to another part of the routine.'));
      break;
    case ROLE.ERROR_HANDLING:
      lines.push(pick(
        '異常が起きたときの行き先です。ここに来ると、処理は通常の流れには戻りません。',
        'The path taken when something has gone wrong; control does not return to the normal flow.'));
      break;
    case ROLE.VALUE_CALCULATION:
      lines.push(pick(
        '値を計算して作っています。', 'Computes a value.'));
      break;
    case ROLE.REGISTER_SETUP:
      lines.push(pick(
        'このあと使う値を、手元に用意しています。', 'Gets the values it will need into place.'));
      lines.push(...describeInputs(block));
      break;
    case ROLE.CLEANUP:
      lines.push(pick(
        '確保していたスタックフレームを解放し、退避していたレジスタを復元しています。関数終了（エピローグ）の典型的な処理です。',
        'Gives back the work area and restores the values it borrowed — the routine is wrapping up.'));
      break;
    case ROLE.FUNCTION_EXIT:
      lines.push(pick(
        '呼び出し元へ戻ります。', 'Returns to whoever called this routine.'));
      break;
    default:
      lines.push(pick(
        'この部分が何をしているかは、今の解析情報だけでは特定できませんでした。',
        'What this part does could not be determined from the available information.'));
      break;
  }

  if (block.confidence < 0.5 && block.role !== ROLE.UNKNOWN) {
    lines.push(pick('※ 手がかりが少ないため、この説明は確かではありません。',
      'Note: little evidence here, so this description is uncertain.'));
  }
  void model;
  return lines.filter(Boolean);
}

/** 呼び出しの引数を、分かる範囲で説明する。分からないものは分からないと言う。 */
function describeArgs(call) {
  const out = [];
  if (!call || !call.api || !call.api.args) return out;
  const known = [];
  const unknown = [];
  for (const a of call.args) {
    const role = call.api.args[a.index];
    if (!role) continue;
    const label = argLabel(role);
    if (!label) continue;
    if (a.value && a.value.kind !== 'unknown') {
      if (role === 'size' && a.value.kind === 'imm') {
        known.push(pick(label + 'は ' + a.value.value + ' バイトです。',
          'The ' + label + ' is ' + a.value.value + ' bytes.'));
      } else if (role === 'selector' && a.value.text) {
        continue;   // メソッド名はすでに見出しと 1 文目で言っている
      } else {
        known.push(pick(label + 'は' + describeValue(a.value) + 'です。',
          'The ' + label + ' is ' + describeValue(a.value) + '.'));
      }
    } else {
      unknown.push(label);
    }
  }
  out.push(...known);
  if (unknown.length) {
    out.push(pick(
      unknown.join('・') + 'が何なのかは、今の解析情報だけでは特定できません。',
      'What the ' + unknown.join(' and ') + ' actually is cannot be determined from the available information.'));
  }
  return out;
}

function describeInputs(block) {
  const out = [];
  for (const i of block.inputs || []) {
    if (!i.value || i.value.kind === 'unknown') continue;
    if (i.value.kind === 'arg' || i.value.kind === 'string' || i.value.kind === 'callResult') {
      out.push(pick('渡そうとしているのは' + describeValue(i.value) + 'です。',
        'The value being passed is ' + describeValue(i.value) + '.'));
    }
    if (out.length >= 2) break;
  }
  return out;
}

function describeRefs(block) {
  const out = [];
  for (const r of block.refs || []) {
    if (r.text) {
      out.push(pick('指しているのは「' + trim(r.text) + '」という文字列です。',
        'It points at the text “' + trim(r.text) + '”.'));
    }
    if (out.length >= 2) break;
  }
  return out;
}

/* ── 関数の説明（Phase 8 / 9） ─────────────────────────────── */

const FEATURE_LABEL = {
  network: ['ネットワーク通信', 'network communication'],
  security: ['セキュリティ（暗号・秘密情報・解析対策）', 'security'],
  storage: ['データの保存と読み出し', 'storage'],
  ui: ['画面の表示', 'the user interface'],
  objc: ['オブジェクトの操作', 'object handling'],
  data: ['データの加工', 'data manipulation'],
  diagnostics: ['記録とエラー処理', 'logging and errors'],
  runtime: ['ランタイム機構', 'runtime plumbing'],
};

export function featureLabel(id) {
  const e = typeof id === "string" && Object.hasOwn(FEATURE_LABEL, id) ? FEATURE_LABEL[id] : null;
  return e ? pick(e[0], e[1]) : null;
}

/**
 * 関数を開いたときに最初に見せる「日本語の流れ」。
 *
 * @returns {{headline:string, steps:string[], purpose:string[], evidence:string[],
 *            confidence:number, features:string[]}}
 */
export function functionStory(model, name) {
  const f = model.facts;
  const steps = [];
  let last = '';
  // 最後の ret より後ろは、詰め物や次の関数のかけら。流れには入れない。
  let end = model.semantic.length;
  for (let i = model.semantic.length - 1; i >= 0; i--) {
    if (model.semantic[i].role === ROLE.FUNCTION_EXIT) { end = i + 1; break; }
  }
  for (let i = 0; i < end; i++) {
    const b = model.semantic[i];
    if (b.role === ROLE.FUNCTION_ENTRY || b.role === ROLE.CLEANUP) continue;
    const s = stepLabel(b);
    if (!s || s === last) continue;
    last = s;
    steps.push(s);
    if (steps.length >= 12) break;
  }
  if (!steps.length) steps.push(pick('内容を特定できませんでした', 'nothing could be identified'));

  const purpose = [];
  const rawLabel = typeof name === 'string' ? name : (name && name.name) || null;
  const label = rawLabel ? trim(shortName(rawLabel), 48) : null;
  const who = label ? pick('この関数（' + label + '）', 'this function (' + label + ')') : pick('この処理', 'this routine');
  const Who = pick(who, who.charAt(0).toUpperCase() + who.slice(1));

  const isJa = pick(true, false);
  const featureLabels = f.features.map(featureLabel).filter(Boolean);
  if (f.features.length) {
    purpose.push(isJa
      ? Who + 'は、' + featureLabels.join('と') + 'に関わる処理をしています。'
      : Who + ' is involved in ' + featureLabels.join(' and ') + '.');
  }
  /*
   * 呼んでいるメソッドの名前。人が付けた言葉がそのまま残っている唯一の場所なので、
   * この 1 文がいちばん役に立つ。だから機能の分類より先に出す。
   */
  const sels = uniq((model.calls || []).map((c) => c.selector).filter(Boolean));
  if (sels.length) {
    const topSels = sels.slice(0, 8);
    purpose.unshift(isJa
      ? '「' + topSels.join('」「') + '」' +
          (sels.length > 8 ? ' など ' + sels.length + ' 個' : '') + 'というメソッドを呼んでいます。' +
          'メソッドの名前は人が付けたものなので、この関数が何の担当かを知る手がかりになります。'
      : 'It calls the methods ' + topSels.map((x) => '“' + x + '”').join(', ') +
          '. Method names are written by people, so they say a lot about what this is for.');
  }
  /*
   * 言語のしくみ（ARC・Swift ランタイム・C++ の下ごしらえ）は、
   * どの関数にも入っていて、その関数が何をしているかを何も言っていない。
   * ほかに言うことがあるなら、そちらを先に出す。
   */
  const meaty = f.apis.filter((a) => a.cat !== 'runtime');
  const apiPhrases = (meaty.length ? meaty : f.apis).map((a) => apiShort(a.id)).filter(Boolean);
  if (apiPhrases.length) {
    const topApis = uniq(apiPhrases).slice(0, 4);
    purpose.push(isJa
      ? '具体的には、' + topApis.join('・') + 'といった処理を行っています。'
      : 'Concretely it does the following: ' + topApis.join(', ') + '.');
  }
  if (f.strings && f.strings.length) {
    const topStrs = f.strings.slice(0, 3).map((s) => trim(s, 24));
    purpose.push(isJa
      ? '「' + topStrs.join('」「') + '」といった文字列を使っています。'
      : 'It uses the text ' + topStrs.map((s) => '“' + s + '”').join(', ') + '.');
  }
  // 名前は分かるが意味は分からない呼び出し。ここから先へ辿るための手がかりになる。
  const apiNames = new Set((f.apis || []).map((a) => a.name));
  const plain = (f.calledNames || []).filter((c) => !apiNames.has(c.name));
  if (plain.length) {
    const topPlain = plain.slice(0, 4).map((c) => trim(shortName(c.name), 36));
    purpose.push(isJa
      ? topPlain.map((s) => '「' + s + '」').join('、') +
          (plain.length > 4 ? ' など ' + plain.length + ' 種類' : '') +
          'という名前の処理を呼んでいます。それぞれが何をしているかは、その関数をたどると分かります。'
      : 'It calls ' + topPlain.map((s) => '“' + s + '”').join(', ') +
          (plain.length > 4 ? ' and ' + (plain.length - 4) + ' more' : '') +
          '. Follow each one to see what it does.');
  }
  if (f.loops) {
    purpose.push(pick('同じ処理を繰り返す部分があります。', 'Part of it repeats in a loop.'));
  }
  if (f.indirectCalls) {
    purpose.push(pick(
      '行き先が実行時に決まる呼び出しがあるため、ここから先はこのツールだけでは追えません。',
      'Some calls are resolved at run time, so the trail stops there for static analysis.'));
  }
  if (!purpose.length) {
    const why = f.calls
      ? pick('呼んでいる相手の名前が残っておらず、読める文字列も使っていないため、手がかりがありません。',
        'the routines it calls have no names left and it uses no readable text')
      : pick('ほかの処理を呼ばず、読める文字列も使っていないため、手がかりがありません。',
        'it calls nothing else and uses no readable text');
    purpose.push(pick(
      Who + 'が何のためのものかは、今の情報だけでは特定できませんでした。' + why,
      'What ' + who + ' is for could not be determined: ' + why + '.'));
  }

  const evidence = uniq(f.evidence.map(evidenceText).filter(Boolean)).slice(0, 6);

  return {
    headline: headlineOf(f, name),
    steps,
    purpose,
    evidence,
    confidence: f.confidence,
    features: featureLabels,
  };
}

function headlineOf(f, name) {
  const main = f.mainRole || { kind: 'plain' };
  if (main.kind === 'api') {
    const label = featureLabel(({
      network: 'network', secret: 'security', crypto: 'security', antidebug: 'security',
      storage: 'storage', io: 'storage', database: 'storage', ui: 'ui', objc: 'objc',
      string: 'data', memory: 'data', log: 'diagnostics', error: 'diagnostics',
      concurrency: 'runtime',
    })[main.cat] || 'data');
    return pick(label + 'に関わる処理', 'a routine dealing with ' + label);
  }
  if (main.kind === 'tiny') return pick('とても短い処理', 'a very short routine');
  if (main.kind === 'calls') return pick('ほかの処理を順に呼び出している処理', 'a routine that calls others in turn');
  if (main.kind === 'loop') return pick('繰り返しを含む処理', 'a routine with a loop');
  if (main.kind === 'branchy') return pick('条件で枝分かれする処理', 'a routine that branches on conditions');
  void name;
  return pick('内容を特定できていない処理', 'a routine that has not been identified');
}

function uniq(arr) {
  const seen = new Set();
  const out = [];
  for (const a of arr) {
    if (!a || seen.has(a)) continue;
    seen.add(a);
    out.push(a);
  }
  return out;
}

/* ────────────────────────────────────────────────────────────
   目的から探す — 候補の理由を読み上げる
   ──────────────────────────────────────────────────────────── */

/* 負の数は `0x-60` ではなく `-0x60`。16 進の中に符号を混ぜない。 */
const hex = (v) => {
  if (v == null) return '';
  const n = safeBigInt(v);
  if (n == null) return String(v);
  return (n < 0n ? '-0x' : '0x') + (n < 0n ? -n : n).toString(16).toUpperCase();
};

/**
 * `x29 - 0x60` のように、ずらし幅の符号を演算子として書く。
 *
 * スタックの上（関数の中だけで使う一時的な値）は必ず負になるので、
 * ここを素直に足すと `x29 + 0x-60` という、読めないものが画面に出る。
 */
const atOffset = (base, disp) => {
  if (disp == null) return String(base);
  const n = safeBigInt(disp);
  if (n == null || n === 0n) return String(base);
  return base + (n < 0n ? ' - 0x' : ' + 0x') + (n < 0n ? -n : n).toString(16).toUpperCase();
};

/* ── フィールドの言い換え ────────────────────────────────────
 *
 * ここがこのツールでいちばん効く言い換え。
 *   「x0 + 0x20 の値」  →  「BattleManager の hp」
 * Objective-C のクラス表から名前が取れたときだけ使う。取れなければ元のまま。
 */

/** 型を初心者の言葉に。分からなければ null。 */
export function typeWord(type) {
  if (!type) return null;
  switch (type.kind) {
    case 'int':
      return pick((type.bytes || 4) + ' バイトの整数', (type.bytes || 4) + '-byte integer');
    case 'float':
      return pick((type.bytes || 4) + ' バイトの小数', (type.bytes || 4) + '-byte number with decimals');
    case 'bool': return pick('はい／いいえ', 'a yes/no flag');
    case 'object':
      return type.className
        ? pick(type.className + ' のオブジェクト', 'a ' + type.className + ' object')
        : pick('オブジェクト', 'an object');
    case 'cstring': return pick('文字列', 'text');
    case 'class': return pick('クラス', 'a class');
    case 'selector': return pick('メソッド名', 'a method name');
    case 'block': return pick('あとで実行される処理', 'a block of code');
    case 'pointer': return pick('ほかの場所を指す値', 'a pointer to somewhere else');
    case 'struct':
      return type.name
        ? pick(type.name + ' というまとまり', 'a ' + type.name + ' structure')
        : pick('データのまとまり', 'a structure');
    case 'array': return pick('並び', 'an array');
    default: return null;
  }
}

/** フィールド 1 つの呼び名。「BattleManager の hp」 */
export function fieldName(field, withClass = true) {
  if (!field) return null;
  const plain = field.plain || String(field.name || '').replace(/^_+/, '');
  if (!plain) return null;
  if (withClass && field.className) {
    return pick(field.className + ' の ' + plain, plain + ' of ' + field.className);
  }
  return plain;
}

/**
 * 場所の呼び名。フィールド名が分かればそれを、分からなければレジスタ＋ずらし幅を。
 * 分かるふりはしない。
 */
/** レジスタ名を初心者向けの日本語に言い換える。 */
export function plainRegName(reg) {
  if (!reg) return pick('ある値', 'a value');
  const r = String(reg).trim().toLowerCase();
  if (r === 'xzr' || r === 'wzr' || r === 'zr') return pick('0（ゼロ）', '0 (zero)');
  if (r === 'sp' || r === 'wsp' || r === 'x29' || r === 'fp') return pick('一時変数エリア', 'the local work area');
  if (r === 'x30' || r === 'lr') return pick('呼び出し元への戻り先', 'the return address');
  const gp = /^[xw](\d{1,2})$/.exec(r);
  if (gp) {
    const n = Number(gp[1]);
    if (n <= 7) return pick((n + 1) + '番目の入力', 'input ' + (n + 1));
    if (n >= 19 && n <= 28) return pick('処理中に保持している値', 'a carried value');
    return pick('一時的な計算値', 'a temporary value');
  }
  const fp = /^[bhsdqv](\d{1,2})$/.exec(r);
  if (fp) {
    const n = Number(fp[1]);
    if (n <= 7) return pick((n + 1) + '番目の小数入力', 'decimal input ' + (n + 1));
    if (n >= 8 && n <= 15) return pick('処理中に保持している小数値', 'a carried decimal value');
    return pick('一時的な小数値', 'a temporary decimal value');
  }
  return pick('ある値', 'a value');
}

/** 命令・演算名を初心者向けの日本語に言い換える。 */
export function plainOpName(op) {
  const name = String(op || '').trim().toLowerCase();
  switch (name) {
    case 'add': case 'adds': return pick('足し算', 'addition');
    case 'sub': case 'subs': return pick('引き算', 'subtraction');
    case 'mul': case 'madd': case 'msub': case 'smull': case 'umull': return pick('掛け算', 'multiplication');
    case 'sdiv': case 'udiv': return pick('割り算', 'division');
    case 'smod': case 'umod': case 'srem': case 'urem': return pick('余りの計算', 'remainder');
    case 'fadd': return pick('小数の足し算', 'float addition');
    case 'fsub': return pick('小数の引き算', 'float subtraction');
    case 'fmul': case 'fmadd': case 'fmsub': return pick('小数の掛け算', 'float multiplication');
    case 'fdiv': return pick('小数の割り算', 'float division');
    case 'lsl': case 'shl': return pick('2のべき乗での掛け算', 'power-of-two scaling');
    case 'lsr': case 'asr': case 'shr': case 'sar': return pick('2のべき乗での割り算', 'power-of-two division');
    case 'and': case 'orr': case 'or': case 'eor': case 'xor': case 'bic': return pick('ビット演算', 'bit operation');
    case 'mov': case 'movz': case 'movk': case 'movn': return pick('値の代入', 'assignment');
    case 'csel': case 'csinc': case 'csinv': case 'csneg': return pick('条件による値の選択', 'conditional selection');
    default: return pick('計算', 'computation');
  }
}

function safeCountText(v) {
  if (typeof v === 'bigint') return v.toLocaleString();
  if (typeof v === 'number' && Number.isFinite(v)) return v.toLocaleString();
  if (typeof v === 'string' && v.trim() !== '') {
    const parsed = Number(v);
    if (Number.isFinite(parsed)) return parsed.toLocaleString();
  }
  return '0';
}

function safeBigInt(v) {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number') return Number.isSafeInteger(v) ? BigInt(v) : null;
  if (typeof v === 'string' && v.trim() !== '') {
    try { return BigInt(v.trim()); } catch { return null; }
  }
  return null;
}

function plainOffset(v) {
  const n = safeBigInt(v);
  if (n == null) return '';
  const abs = (n < 0n ? -n : n).toString(10);
  return pick('先頭から ' + abs + ' バイト目', 'byte ' + abs);
}

/** 初心者向けの場所の呼び名。生レジスタや +0x20 を直接出さない。 */
export function plainPlaceName(field, base, disp) {
  const named = fieldName(field);
  if (named) return named;
  if (!base) return pick('メモリ上のデータ', 'data in memory');
  const b = String(base).trim().toLowerCase();
  if (b === 'sp' || b === 'wsp' || b === 'x29' || b === 'fp') {
    return pick('一時変数', 'a temporary variable');
  }
  const gp = /^[xw](\d{1,2})$/.exec(b);
  if (gp) {
    const n = Number(gp[1]);
    if (n === 0) return pick('このオブジェクトの属性', 'a property of this object');
    if (n >= 1 && n <= 7) {
      const dispVal = safeBigInt(disp);
      const hasDisp = dispVal != null && dispVal !== 0n;
      return hasDisp
        ? pick((n + 1) + '番目の入力データの属性', 'a property of input data ' + (n + 1))
        : pick((n + 1) + '番目の入力データ', 'input data ' + (n + 1));
    }
    if (n >= 19 && n <= 28) return pick('保持しているデータの属性', 'a property of a retained object');
  }
  return pick('メモリ上のデータ', 'data in memory');
}

export function placeName(field, base, disp, opts) {
  if (opts && opts.beginner) return plainPlaceName(field, base, disp);
  const named = fieldName(field);
  if (named) return named;
  if (!base) return pick('ある場所', 'somewhere');
  return atOffset(base, disp);
}

/** ★★★★☆ の見た目。 */
export function starsText(n) {
  const k = Math.max(1, Math.min(5, n | 0));
  return '★'.repeat(k) + '☆'.repeat(5 - k);
}

/** A function found by the form of its code alone. It never names the value. */
export function valueForm(d) {
  // REG-MEMBER-GROWS (tests/member-masked-value.test.mjs): the callee is known by a text near other callers.
  if (d?.gives) {
    const writer = d.writer != null ? hex(d.writer) + ' ' : '', text = d.text ? trim(d.text, 28) : '';
    const one = d.adds !== d.subtracts;
    return pick('値を' + (!one ? '変える' : d.adds ? '増やす' : '減らす') + '量を ' + writer + 'に渡している。同じ処理は「' + text + '」の文字がある処理からも呼ばれている（推定）',
      'it hands ' + writer + 'an amount that ' + (!one ? 'changes' : d.adds ? 'raises' : 'lowers') + ' the value; code with “' + text + '” calls it too (inferred)');
  }
  if (d?.delegated) return pick('呼び出し先で保存された値を変更している可能性がある（何の値かは不明）',
    'a function it calls may change a stored value (which value is unknown)');
  const how = d?.adds && d?.subtracts ? pick('増減している', 'adds to or subtracts from')
    : d?.adds ? pick('増やしている', 'adds to') : d?.subtracts ? pick('減らしている', 'subtracts from') : null;
  const what = how && d.masked ? pick('暗号化（XOR）して保存された値を、受け取った量だけ' + how + '（何の値かは' + (d.text ? '推定）' : '不明）'),
    'it ' + how + ' a value stored encrypted (XOR) by a given amount (which value is ' + (d.text ? 'inferred)' : 'unknown)'))
    : how ? pick('受け取った量だけ保存された値を' + how + '（何の値かは不明）', 'it ' + how + ' a stored value by a given amount (which value is unknown)')
    : pick('保存された値を書き換えている（何の値かは不明）', 'it changes a stored value (which value is unknown)');
  const text = d?.text ? trim(d.text, 28) : '';
  if (!text) return what;
  // Where the word of the question was seen. That is a hint, not a proof.
  return what + (d.where === 'own' ? pick('。この処理の中に「' + text + '」の文字がある', '; “' + text + '” appears in it')
    : pick('。「' + text + '」の文字がある処理から呼ばれている', '; code with “' + text + '” calls it'));
}

/**
 * 候補の点数の内訳 1 行ぶん。
 * 「+20 「ダメージ」という文字列を参照している」のように、点と理由を並べて出す。
 */
export function reasonText(r) {
  if (!r) return '';
  const d = r.detail || {};
  switch (r.code) {
    case 'string-ref':
      return pick('「' + evidenceExcerpt(d.text, 28, d.term) + '」という文字列を、この関数が実際に参照している',
        'this function really does reference the text “' + evidenceExcerpt(d.text, 28, d.term) + '”');
    case 'name-match':
      return pick('関数の名前「' + trim(shortName(d.name), 40) + '」が目的の言葉を含んでいる',
        'the function name “' + trim(shortName(d.name), 40) + '” contains the word you are looking for');
    case 'class-owner':
      return pick('クラス「' + trim(shortName(d.name || d.owner), 36) + '」に属するメソッドだから',
        'it belongs to class “' + trim(shortName(d.name || d.owner), 36) + '”');
    case 'callee-name':
      return pick('目的の言葉を含む処理「' + trim(shortName(d.name), 32) + '」を呼んでいる',
        'it calls “' + trim(shortName(d.name), 32) + '”, whose name matches');
    case 'caller-name':
      return pick('目的の言葉を含む処理「' + trim(shortName(d.name), 32) + '」から呼ばれている',
        'it is called by “' + trim(shortName(d.name), 32) + '”, whose name matches');
    case 'calls-match':
      return pick('有力候補' + (d.toName ? '「' + trim(shortName(d.toName), 24) + '」' : '') + 'を呼んでいる',
        'it calls another strong candidate');
    case 'called-by-match':
      return pick('有力候補' + (d.fromName ? '「' + trim(shortName(d.fromName), 24) + '」' : '') + 'から呼ばれている',
        'it is called by another strong candidate');
    case 'state-key':
      return d.writes
        ? pick('「' + trim(d.key, 28) + '」という名前で保存・送信される値を書き換えている',
          'it writes the value that the program saves or sends as “' + trim(d.key, 28) + '”')
        : pick('「' + trim(d.key, 28) + '」という名前で保存・送信される値を扱っている',
          'it uses the value that the program saves or sends as “' + trim(d.key, 28) + '”');
    case 'field-label':
      if (d.delegated) return pick('呼び出し先が「' + trim(d.label, 28) + '」に関連する項目を変更している可能性がある（推定）',
        'a function it calls may change a field associated with “' + trim(d.label, 28) + '” (inferred)');
      return d.keyed
        ? pick('「' + trim(d.label, 28) + '」という名前の値を計算して書き戻している',
          'it computes and stores the value named “' + trim(d.label, 28) + '”')
        : pick('「' + trim(d.label, 28) + '」の表示や保存で使われる項目を書き換えている（同じ項目かは推定）',
          'it changes the field used next to “' + trim(d.label, 28) + '” (the same field by inference)');
    case 'value-form':
      return valueForm(d);
    case 'countdown':
      return pick('保存された時間を減らして0と比べている（何の時間かは未確認）',
        'it counts a stored time down and compares it with zero (which time is unverified)');
    case 'partial-numeric':
      return pick('開始位置からの限られた範囲で数値計算を観測（用途未確認）',
        'arithmetic observed in a bounded window (purpose unverified)');
    case 'virtual-update':
      return pick('同じ対象を読み直す更新の形（値の用途未確認）',
        'read–update–reread pattern on the same receiver (purpose unverified)');
    case 'numeric': {
      const parts = [];
      if (d.mul) parts.push(pick(d.mul + ' 回の掛け算', d.mul + ' multiplications'));
      if (d.div) parts.push(pick(d.div + ' 回の割り算', d.div + ' divisions'));
      if (d.fmul) parts.push(pick(d.fmul + ' 回の小数の掛け算', d.fmul + ' float multiplications'));
      if (d.farith) parts.push(pick(d.farith + ' 回の小数の足し引き', d.farith + ' float add/subtracts'));
      return pick('中で数値の計算をしている（' + parts.join('・') + '）',
        'it does arithmetic inside (' + parts.join(', ') + ')');
    }
    case 'store':
      return pick('計算した値をメモリへ書き込んでいる（' + d.n + ' か所）',
        'it writes values back into memory (' + d.n + ' places)');
    case 'compare':
      return pick('値を比較している（' + d.n + ' か所）— しきい値判定の可能性がある',
        'it compares values (' + d.n + ' places)');
    case 'popular':
      return pick('多数の箇所から呼ばれている（' + d.n + ' か所）— 中核処理に近い',
        'it is called from ' + d.n + ' places — close to the main flow');
    case 'size-penalty': {
      const n = safeCountText(d.n);
      return pick('命令が ' + n + ' 個と大きすぎて、目的の計算そのものとは考えにくい',
        'it is very large (' + n + ' instructions), so it is unlikely to be the calculation itself');
    }
    case 'vendor': {
      const who = d.vendor || pick('外部のライブラリ', 'a third-party library');
      const proof = d.where === 'string'
        ? pick('参照している文字列「' + trim(d.text, 24) + '」', 'the text it references, “' + trim(d.text, 24) + '”')
        : pick('名前', 'its name');
      return pick(proof + 'から、これはアプリ本体ではなく ' + who + '（組み込み SDK）由来です。アプリ固有の数値の答えにはなりません',
      proof + ' shows this belongs to ' + who + ', a bundled SDK — not to the game itself');
    }
    case 'crypto-const': {
      const label = d.name || d.algo || pick('暗号定数テーブル', 'a cryptographic constant table');
      return pick('暗号アルゴリズムの定数（' + trim(label, 32) + '）を参照している',
        'references a cryptographic constant (' + trim(label, 32) + ')');
    }
    default:
      return '';
  }
}

/** その理由が「事実」か「解釈」か。UI の見た目を変えるための語。 */
export function certaintyWord(kind) {
  if (kind === 'fact') return pick('事実', 'fact');
  if (kind === 'unknown') return pick('不明', 'unknown');
  return pick('推測', 'inference');
}

/* ────────────────────────────────────────────────────────────
   関数レポート — 事実 / 推測 / 不明
   ──────────────────────────────────────────────────────────── */

/** FACT の 1 行。ここに書けるのは、バイナリから直接読めることだけ。 */
export function factText(f) {
  if (!f) return '';
  const d = f.detail || {};
  switch (f.code) {
    case 'instructions': {
      const n = Number(d.n || 0).toLocaleString();
      return pick('命令が ' + n + ' 個ある', n + ' instructions');
    }
    case 'calls':
      return pick('ほかの処理を ' + (d.n ?? 0) + ' 回呼んでいます（うち名前が分かるのは ' + (d.named ?? 0) + ' 回）',
        'calls other routines ' + (d.n ?? 0) + ' times (' + (d.named ?? 0) + ' of them have names)');
    case 'call-named':
      return pick('「' + trim(shortName(d.name || ''), 40) + '」を呼んでいる', 'calls “' + trim(shortName(d.name || ''), 40) + '”');
    case 'selector':
      return d.selector
        ? pick('「' + trim(d.selector, 40) + '」というメソッドを呼んでいます', 'sends the message “' + trim(d.selector, 40) + '”')
        : pick('メソッドを呼んでいる', 'sends a message');
    case 'string-ref': {
      const at = hex(d.addr);
      return pick('文字列「' + evidenceExcerpt(d.text, 32, d.term) + '」' + (at ? '（' + at + '）' : '') + 'を参照している',
        'references the text “' + evidenceExcerpt(d.text, 32, d.term) + '”' + (at ? ' at ' + at : ''));
    }
    case 'loops':
      return pick('後方分岐が ' + (d.n ?? 0) + ' か所あります（ループの可能性）', (d.n ?? 0) + ' backward branches — loops');
    case 'conditionals':
      return pick('条件分岐が ' + (d.n ?? 0) + ' か所ある', (d.n ?? 0) + ' conditional branches');
    case 'memory':
      return pick('メモリの読み出しが ' + (d.loads ?? 0) + ' 回、書き込みが ' + (d.stores ?? 0) + ' 回あります',
        (d.loads ?? 0) + ' loads and ' + (d.stores ?? 0) + ' stores');
    case 'returns-value':
      return pick('関数の終了前に戻り値レジスタを設定しています（呼び出し元へ値を返している可能性があります）',
        'prepares a return value before exiting');
    case 'arguments': {
      const regs = Array.isArray(d.regs) ? d.regs : [];
      const labels = regs.map((n) => pick((Number(n) + 1) + '番目の入力', 'input ' + (Number(n) + 1)));
      return pick('呼び出し元から ' + regs.length + ' 個の入力' +
        (labels.length ? '（' + labels.join('、') + '）' : '') + 'を受け取って使用しています',
      'receives ' + regs.length + ' input(s)' + (labels.length ? ' (' + labels.join(', ') + ')' : '') + ' from the caller');
    }
    case 'numeric': {
      const parts = [];
      if (d.mul) parts.push(pick('掛け算 ' + d.mul + ' 回', d.mul + ' multiplications'));
      if (d.div) parts.push(pick('割り算 ' + d.div + ' 回', d.div + ' divisions'));
      if (d.fmul) parts.push(pick('小数の掛け算 ' + d.fmul + ' 回', d.fmul + ' float multiplications'));
      if (d.farith) parts.push(pick('小数の足し引き ' + d.farith + ' 回', d.farith + ' float add/subs'));
      return parts.join(pick('・', ', '));
    }
    case 'value-update': {
      const op = d.ops && d.ops.length ? d.ops[d.ops.length - 1] : null;
      const where = plainPlaceName(d.field, d.base, d.disp);
      if (d.kind === 'read') {
        return pick(where + 'から値を読み出している', 'reads a value from ' + where);
      }
      if (d.kind === 'read-modify-write') {
        return pick(where + 'を読み、' + (op ? '「' + opWord(op) + '」という計算をして、' : '') + '書き戻している',
          'reads ' + where + (op ? ', ' + opWord(op) : '') + ', and writes it back');
      }
      return pick(where + 'へ値を書き込んでいる', 'writes a value to ' + where);
    }
    case 'compare-const': {
      const subject = d.register ? plainRegName(d.register) : pick('ある値', 'a value');
      const target = d.value != null ? d.value.toString() : (d.float != null ? String(d.float) : null);
      if (target == null) {
        return pick(subject + 'を定数と比べている', 'compares ' + subject + ' with a constant');
      }
      return pick(subject + 'を ' + target + ' と比べている', 'compares ' + subject + ' with ' + target);
    }
    case 'callers':
      return pick('この関数を呼んでいる箇所が ' + (d.n ?? 0) + ' か所あります', 'called from ' + (d.n ?? 0) + ' places');
    case 'no-callers':
      return pick('この関数を呼んでいる箇所は、このセクション内には見つかりませんでした',
        'nothing in this section calls it');
    case 'indirect-calls':
      return pick('行き先が実行時に決まる呼び出しが ' + (d.n ?? 0) + ' か所あります',
        (d.n ?? 0) + ' calls whose target is decided at run time');
    default:
      return '';
  }
}

/** 演算 1 つを短い言葉にする。「10 を足す」「2 倍する」。 */
function opWord(op) {
  const name = op && op.op ? op.op : '';
  const n = op && op.imm != null ? op.imm.toString() : null;
  switch (name) {
    case 'add': case 'adds': return n ? pick(n + ' を足す', 'add ' + n) : pick('足し算をする', 'add');
    case 'sub': case 'subs': return n ? pick(n + ' を引く', 'subtract ' + n) : pick('引き算をする', 'subtract');
    case 'mul': case 'madd': case 'msub':
      return n ? pick(n + ' を掛ける', 'multiply by ' + n) : pick('掛け算をする', 'multiply');
    case 'sdiv': case 'udiv': return pick('割り算をする', 'divide');
    case 'fmul': return pick('小数の掛け算をする', 'multiply (float)');
    case 'fdiv': return pick('小数の割り算をする', 'divide (float)');
    case 'fadd': return pick('小数の足し算をする', 'add (float)');
    case 'fsub': return pick('小数の引き算をする', 'subtract (float)');
    case 'and': case 'orr': case 'eor': case 'bic': return pick('ビット単位の演算をする', 'do bit operations');
    case 'lsl': {
      const f = safeShiftFactor(op && op.imm);
      return f ? pick(f + ' 倍する', 'multiply by ' + f) : pick('左へずらす', 'shift left');
    }
    case 'lsr': case 'asr': {
      const f = safeShiftFactor(op && op.imm);
      return f ? pick(f + ' で割る', 'divide by ' + f) : pick('右へずらす', 'shift right');
    }
    case 'mov': case 'movz': return pick('別の値に入れ替える', 'replace with another value');
    case 'csel': case 'csinc': return pick('条件によって値を選ぶ', 'pick a value depending on a condition');
    default: return pick('計算する', 'compute');
  }
}

/** INFERENCE の 1 行。必ず確度と根拠が付く前提で書く。 */
export function inferenceText(i) {
  if (!i) return '';
  const d = i.detail || {};
  switch (i.code) {
    case 'purpose-feature':
      return pick('この関数は ' + (d.features || []).map(featureLabel).filter(Boolean).join('と') +
        ' に関わる処理を行っている可能性が高いです',
      'this function is probably involved in ' + (d.features || []).map(featureLabel).filter(Boolean).join(' and '));
    case 'purpose-selector':
      return pick('呼んでいるメソッド名（' + (d.selectors || []).slice(0, 3).join('、') +
        '）から見て、その担当と推測されます',
      'the method names it sends (' + (d.selectors || []).slice(0, 3).join(', ') + ') suggest what it is for');
    case 'value-holder': {
      const where = plainPlaceName(d.field, d.base, d.disp);
      return pick(where + ' が、この関数で扱われている値そのものである可能性が高いです',
        where + ' is probably the value this function works on');
    }
    case 'threshold-check':
      return pick('定数との比較で処理を分岐しているため、上限や条件の判定が含まれる可能性があります',
        'it compares against fixed numbers, so there is probably a limit or condition check');
    case 'goal-related':
      return pick('探している「' + (d.label || '') + '」に関係している可能性があります',
        'this may be related to “' + (d.label || '') + '”');
    default:
      return '';
  }
}

/** UNKNOWN の 1 行。ここを言わないツールは信用できない。 */
export function unknownText(u) {
  if (!u) return '';
  const d = u.detail || {};
  switch (u.code) {
    case 'indirect-target':
      return pick('行き先が実行時に決まる呼び出しが ' + d.n + ' か所あり、その先はこのツールでは追えません。',
        d.n + ' calls are resolved at run time; this tool cannot follow them.');
    case 'unnamed-calls':
      return pick('名前の残っていない呼び出しが ' + d.n + ' か所あり、それが何をするかは分かりません。',
        d.n + ' calls have no name information, so what they do is unknown.');
    case 'no-strings':
      return pick('読める文字列を参照していないため、言葉からの手がかりはありません。',
        'it references no readable text, so there is no word-level clue.');
    case 'truncated':
      return pick('関数が大きすぎるため、途中までしか解析していません。',
        'the function is too large; only the first part was analysed.');
    case 'stats-partial':
      return pick('セクションが大きいため、命令の統計は一部だけです。',
        'the section is large, so the instruction statistics cover only part of it.');
    case 'goal-unrelated':
      return pick('探しているものとの結びつきは、この関数の中には見つかりませんでした。',
        'no link to what you are looking for was found in this function.');
    case 'runtime-meaning':
      return pick('この値が実行時に何を意味するかは、静的な解析だけでは確定できません。' +
        '最後は実際に動かして確かめる必要があります。',
      'What these values mean at run time cannot be settled by static analysis alone.');
    default:
      return '';
  }
}

/* ────────────────────────────────────────────────────────────
   ひとこと — 説明の一番上の段
   ────────────────────────────────────────────────────────────

   詳しい説明は、詳しすぎると「で、何がしたい処理なの？」が消える。
   だから最初に出すのは必ず 1 行にする。詳細は、降りたい人だけが降りる。

   優先順位は「利用者にとっての価値」の順:
     1. 値を書き換えている（＝改造したい人が探しているもの）
     2. 何のメソッドか（クラス名とメソッド名が分かっている）
     3. 何の機能に関わるか（API から）
     4. 分からない → 分からないと言う                            */

/**
 * 値をどう変えているか、を 1 語で。「10 減らす」「2 倍にする」。
 * 数が分からないときは「計算した値だけ減らす」のように、分かる範囲で言う。
 */
export function changeVerb(step) {
  if (!step) return pick('書き換える', 'change');
  const n = step.imm != null ? step.imm.toString() : null;
  switch (step.op) {
    case 'add': case 'adds':
      return n ? pick(n + ' 増やす', 'add ' + n + ' to') : pick('計算した値だけ増やす', 'increase');
    case 'sub': case 'subs':
      return n ? pick(n + ' 減らす', 'subtract ' + n + ' from') : pick('計算した値だけ減らす', 'decrease');
    case 'mul': case 'madd':
      return n ? pick(n + ' 倍にする', 'multiply by ' + n) : pick('掛け算で書き換える', 'multiply');
    case 'msub': return pick('掛け算した値だけ減らす', 'subtract a product from');
    case 'sdiv': case 'udiv': return pick('割り算で減らす', 'divide');
    case 'fmul': return pick('小数の掛け算で書き換える', 'multiply (float)');
    case 'fadd': return pick('小数の足し算で増やす', 'add (float)');
    case 'fsub': return pick('小数の引き算で減らす', 'subtract (float)');
    case 'lsl': {
      const f = safeShiftFactor(step.imm);
      return f ? pick(f + ' 倍にする', 'multiply by ' + f) : pick('倍にする', 'scale up');
    }
    case 'lsr': case 'asr': {
      const f = safeShiftFactor(step.imm);
      return f ? pick(f + ' で割る', 'divide by ' + f) : pick('割る', 'scale down');
    }
    case 'and': case 'orr': case 'eor': case 'bic':
      return pick('ビット単位で書き換える', 'change bit by bit');
    case 'mov': case 'movz': return pick('別の値に入れ替える', 'replace');
    case 'csel': case 'csinc': return pick('条件によって入れ替える', 'replace depending on a condition');
    default: return pick('計算した値に書き換える', 'replace with a computed value');
  }
}

const ONE_LINER_ARITH_OPS = new Set([
  'add', 'adds', 'fadd',
  'sub', 'subs', 'fsub', 'msub',
  'mul', 'madd', 'fmul', 'lsl',
  'sdiv', 'udiv', 'fdiv', 'lsr', 'asr',
]);

function selectPrimaryEditStep(steps) {
  if (!Array.isArray(steps) || !steps.length) return null;
  for (let i = steps.length - 1; i >= 0; i--) {
    const s = steps[i];
    if (!s || s.signMaskClampPart || s.signMaskClamp) continue;
    if (ONE_LINER_ARITH_OPS.has(s.op)) return s;
  }
  for (let i = steps.length - 1; i >= 0; i--) {
    const s = steps[i];
    if (!s || s.signMaskClampPart || s.signMaskClamp) continue;
    return s;
  }
  return steps[steps.length - 1];
}

/** 関数レポートから、1 行の要約を作る。 */
export function oneLiner(report, name) {
  if (!report) return '';
  const edit = report.editTargets && report.editTargets[0];
  if (edit) {
    const where = plainPlaceName(edit.field, edit.location.base, edit.location.disp);
    const step = selectPrimaryEditStep(edit.steps);
    const verb = changeVerb(step);
    return pick(where + ' を' + verb + '処理です。', 'It will ' + verb + ' ' + where + '.');
  }

  const owner = report.owner;
  if (owner && owner.sel) {
    return pick(owner.className + ' の「' + owner.sel + '」という処理です。',
      'This is “' + owner.sel + '” on ' + owner.className + '.');
  }

  const sel = report.selectors && report.selectors[0];
  if (sel) {
    return pick('「' + sel + '」というメソッドを呼び出す処理です。',
      'It sends the message “' + sel + '”.');
  }

  const purpose = (report.inferences || []).find((i) => i.code === 'purpose-feature');
  if (purpose && purpose.detail && purpose.detail.features && purpose.detail.features.length) {
    const labels = purpose.detail.features.map(featureLabel).filter(Boolean);
    const label = labels.length <= 2
      ? labels.join(pick('と', ' and '))
      : pick(labels.join('と'), labels.slice(0, -1).join(', ') + ', and ' + labels[labels.length - 1]);
    if (label) return pick(label + ' に関わる処理です。', 'It deals with ' + label + '.');
  }

  const facts = report.facts || [];
  const calls = facts.find((f) => f.code === 'calls');
  if (calls && calls.detail && calls.detail.n) {
    return pick('ほかの処理を ' + calls.detail.n + ' 回呼び出している処理です。',
      'It calls other routines ' + calls.detail.n + ' times.');
  }
  void name;
  return pick('この処理が何をしているかは、特定できませんでした。',
    'What this routine does could not be determined.');
}

/**
 * 「どういうこと」— ひとことの次の段。3 行まで。
 * 入力・出力・変えるもの、という人が知りたい順に並べる。
 */
export function whatItDoes(report) {
  const lines = [];
  if (!report) return lines;
  const facts = report.facts || [];
  const at = (code) => facts.find((f) => f.code === code);

  const args = at('arguments');
  if (args && args.detail.regs.length) {
    lines.push(pick(
      '呼び出し元から ' + args.detail.regs.length + ' 個の値を受け取ります。',
      'It receives ' + args.detail.regs.length + ' value(s) from the caller.'));
  }
  const edit = report.editTargets && report.editTargets[0];
  if (edit) {
    const where = plainPlaceName(edit.field, edit.location.base, edit.location.disp);
    const type = edit.field && edit.field.type ? typeWord(edit.field.type) : null;
    lines.push(pick(
      '変えているのは ' + where + (type ? '（' + type + '）' : '') + 'です。',
      'What it changes is ' + where + (type ? ' (' + type + ')' : '') + '.'));
  }
  if (at('returns-value')) {
    lines.push(pick('計算した結果を、呼び出し元へ返します。', 'It returns a value to the caller.'));
  }
  const callers = at('callers');
  if (callers) {
    lines.push(pick(
      'この処理は ' + callers.detail.n + ' か所から呼ばれています。',
      'It is called from ' + callers.detail.n + ' place(s).'));
  }
  return lines.slice(0, 4);
}

/** 「次に何をすればいいか」。初心者がいちばん詰まるところ。 */
export function nextStepText(s) {
  if (!s) return '';
  const d = s.detail || {};
  switch (s.code) {
    case 'check-callers':
      return pick('この関数を呼んでいる ' + d.n + ' か所を見て、どんな場面で使われるか確かめる',
        'look at the ' + d.n + ' places that call it, to see when it is used');
    case 'no-callers-hint':
      return pick('呼び出し元が見つからないので、実行時にだけ呼ばれる形（メソッド呼び出しなど）かもしれない',
        'nothing calls it directly — it may only be reached at run time');
    case 'check-inputs': {
      const labels = (d.regs || []).map((n) => pick((Number(n) + 1) + '番目の入力', 'input ' + (Number(n) + 1)));
      return pick('受け取っている入力' + (labels.length ? '（' + labels.join('、') + '）' : '') + 'が何かを、呼び出し元で確かめる',
        'check what the caller passes in' + (labels.length ? ' (' + labels.join(', ') + ')' : ''));
    }
    case 'check-return':
      return pick('返している値が、呼び出し元でどう使われるかを追う',
        'follow the returned value into the caller');
    case 'check-updates':
      return pick('値を書き換えている場所（' + hex(d.addr) + '）を開いて、何を増減させているか見る',
        'open the place that changes the value (' + hex(d.addr) + ') and see what it adds or subtracts');
    case 'check-callees':
      return pick('この関数が呼んでいる ' + d.n + ' 個の処理をたどって、本体がどれか探す',
        'follow the ' + d.n + ' routines it calls to find where the real work happens');
    case 'check-thresholds':
      return pick('比べている数（しきい値）を見て、条件が何かを確かめる',
        'look at the constants it compares against to see what the condition is');
    case 'verify-runtime':
      return pick('最後は実際に動かして、狙った値が変わるかどうかを確かめる',
        'finally, run the app and check whether the value really changes');
    default:
      return '';
  }
}

/* ── 値の流れ ─────────────────────────────────────────────── */

/**
 * 「読んで → 計算して → 書き戻す」を 4 行で見せる。
 * 仕様どおり、変更対象・変更前・演算・変更後を分けて言う。
 */
export function updateLines(update) {
  if (!update) return [];
  const where = plainPlaceName(update.field, update.location.base, update.location.disp);
  const lines = [];
  lines.push(pick('変更対象: ' + where, 'Target: ' + where));
  if (update.from) {
    lines.push(pick('変更前: ' + where + ' に入っている値', 'Before: the value stored at ' + where));
  } else {
    lines.push(pick('変更前: 不明（読み出しが見つかりませんでした）', 'Before: unknown (no matching load was found)'));
  }
  if (update.steps && update.steps.length) {
    const ops = update.steps.map((s) => opWord(s)).join(pick('、そのあと ', ', then '));
    lines.push(pick('演算: ' + ops, 'Operation: ' + ops));
  } else {
    lines.push(pick('演算: なし（そのまま書き込んでいます）', 'Operation: none — the value is stored as-is'));
  }
  lines.push(pick('変更後: その結果を、同じ ' + where + ' へ書き戻す',
    'After: the result is written back to ' + where));
  return lines;
}

/* ── 値の流れ（IR / SSA から作った段） ──────────────────────────
 *
 * updateLines() は dataflow.js が見つけた「更新 1 件」を 4 行にする。
 * こちらは slice.js が IR から取り出した**因果の道**を、そのまま段にする。
 *
 *   引数として受け取った数     x1
 *        ↓
 *   いまの値を読み出す         オブジェクトの +0x20
 *        ↓
 *   足す
 *        ↓
 *   上限で丸める
 *        ↓
 *   同じ場所へ書き戻す         オブジェクトの +0x20
 *
 * 命令もレジスタも読めない人が、数の動きだけを追えるようにするのが狙い。
 * 分からない段は「分かりません」と出す。飛ばして自然に見せない。
 */

/** IR の場所を、人に見せる名前にする。 */
export function flowPlaceName(loc, slotName) {
  if (!loc) return pick('どこか分からない場所', 'an unknown place');
  switch (loc.kind) {
    case 'stack':
      return slotName
        ? pick('この関数内の一時的な格納先（' + slotName + '）',
          'a local slot in this routine (' + slotName + ')')
        : pick('この関数内の一時的な格納先', 'a local slot in this routine');
    case 'field':
      return pick('オブジェクトの ' + offsetText(loc.disp) + ' にある値',
        'the value at ' + offsetText(loc.disp) + ' of the object');
    case 'global':
      return pick('アプリ全体で共有している値（' + hex(loc.address) + '）',
        'an app-wide value at ' + hex(loc.address));
    default:
      return pick('場所が実行時に決まるため、特定できません',
        'a place that is only decided while running');
  }
}

function offsetText(disp) {
  if (disp == null) return pick('不明な位置', 'an unknown offset');
  const v = safeBigInt(disp);
  if (v == null) return pick('不明な位置', 'an unknown offset');
  const abs = v < 0n ? -v : v;
  return (v < 0n ? '-' : '+') + '0x' + abs.toString(16).toUpperCase();
}

const FLOW_COMPUTE = {
  add: ['足す', 'add'], sub: ['引く', 'subtract'], mul: ['掛ける', 'multiply'],
  div: ['割る', 'divide'], mask: ['一部のビットだけ取り出す', 'mask bits'],
  scale: ['桁をずらす（2 の倍数で掛け算・割り算）', 'shift (multiply or divide by a power of two)'],
  rotate: ['ビットを回す', 'rotate bits'], mac: ['掛けてから足す', 'multiply then add'],
  neg: ['符号を反転する', 'negate'], not: ['ビットを反転する', 'invert bits'],
};

/**
 * 段 1 つを「見出し」と「中身」にする。
 * @param {{ kind?: string, value?: { const?: bigint }, location?: unknown, slot?: unknown, indirect?: boolean, op?: string, operands?: Array<{ const?: bigint }> } | null} step slice.js の causalChain / valueChain が返す段
 * @returns {{label:string, text:string, kind:string}|null}
 */
export function flowStepText(step) {
  if (!step) return null;
  const num = (v) => {
    if (!v || v.const == null) return null;
    const n = v.const;
    const signed = BigInt.asIntN(64, n);
    const shown = signed > -1000000n && signed < 1000000n ? signed : n;
    return shown.toLocaleString();
  };
  switch (step.kind) {
    case 'arg':
      return {
        kind: step.kind,
        label: pick('受け取った値', 'Value passed in'),
        text: pick('呼び出し元から渡された値です。', 'This value came from the caller.'),
      };
    case 'const': {
      const n = num(step.value);
      return {
        kind: step.kind,
        label: pick('決められた数', 'A fixed number'),
        text: n != null
          ? pick(n + ' という数が、そのまま書かれています。', 'The number ' + n + ' is written into the code.')
          : pick('その場で用意された数です。', 'A number prepared on the spot.'),
      };
    }
    case 'read':
      return {
        kind: step.kind,
        label: pick('いまの値を読み出す', 'Read the current value'),
        text: flowPlaceName(step.location, step.slot) +
          pick(' から読み出しています。', ' is read.'),
      };
    case 'call':
      return {
        kind: step.kind,
        label: pick('ほかの処理に任せる', 'Hand off to another routine'),
        text: step.indirect
          ? pick('呼び先が実行時に決まるため、この先はここからは追えません。',
            'The target is chosen at run time, so the trail stops here.')
          : pick('別の処理を呼び、その結果を使っています。',
            'Another routine is called and its result is used.'),
      };
    case 'compute': {
      const e = (typeof step.op === "string" && Object.hasOwn(FLOW_COMPUTE, step.op) ? FLOW_COMPUTE[step.op] : null) || null;
      const other = (step.operands || []).map(num).find((x) => x != null);
      return {
        kind: step.kind,
        label: e ? pick(e[0], e[1]) : pick('計算する', 'Compute'),
        text: other != null
          ? pick(other + ' を使って計算しています。', 'Computed using ' + other + '.')
          : pick('読み出した値を使って計算しています。', 'Computed from the value that was read.'),
      };
    }
    case 'clamp': {
      const other = (step.operands || []).map(num).find((x) => x != null);
      return {
        kind: step.kind,
        label: pick('上限・下限で止める', 'Clamp to a limit'),
        text: other != null
          ? pick(other + ' を超えない（下回らない）ように制限しています。',
            'Limited so it does not pass ' + other + '.')
          : pick('決められた値を超えないように制限しています。',
            'Limited so it does not pass a fixed value.'),
      };
    }
    case 'choose':
      return {
        kind: step.kind,
        label: pick('条件で選ぶ', 'Pick by condition'),
        text: pick('条件によって、2 つのうちどちらかの値を使います。',
          'One of two values is used, depending on a condition.'),
      };
    case 'merge':
      return {
        kind: step.kind,
        label: pick('分かれた道が合流する', 'Two paths merge'),
        text: pick('ここまでに分かれていた道の値が、1 つにまとまります。',
          'Values from the different paths come together here.'),
      };
    case 'write':
      return {
        kind: step.kind,
        label: pick('書き込む', 'Write it back'),
        text: flowPlaceName(step.location, step.slot) +
          pick(' へ書き込んでいます。', ' is written.'),
      };
    case 'unknown':
      return {
        kind: step.kind,
        label: pick('ここは読み解けません', 'This step could not be read'),
        text: pick('この命令の意味を特定できませんでした。推測では埋めていません。',
          'The meaning of this instruction could not be established, and nothing has been guessed.'),
      };
    default:
      return null;
  }
}

/** 畳んだ段があることを、正直に 1 行で言う。 */
export function flowElidedText(n) {
  if (!n) return '';
  return pick('ここに、細かい計算が ' + n + ' 段あります（まとめて省略しています）',
    n + ' smaller steps are folded away here');
}

/** ある値が次にどう使われるか、の 1 行。 */
export function useText(u) {
  if (!u) return '';
  const d = u.detail || {};
  switch (u.use) {
    case 'argument':
      return pick('この値を、次の呼び出しに渡している' +
        (d.index != null ? '（' + (d.index + 1) + ' 番目の引数）' : ''),
      'passed to the next call' + (d.index != null ? ' as argument ' + (d.index + 1) : ''));
    case 'store': {
      const where = plainPlaceName(d.field, d.base, d.disp);
      return pick('この値を' + where + 'へ保存している', 'stored into ' + where);
    }
    case 'compare':
      return pick('この値を比べて、進む道を決めている', 'compared, to decide which way to go');
    case 'compute': {
      const opLabel = d.op ? plainOpName(d.op) : '';
      return pick('この値を使って計算している' + (opLabel ? '（' + opLabel + '）' : ''),
        'used in a computation' + (opLabel ? ' (' + opLabel + ')' : ''));
    }
    case 'address':
      return pick('この値を場所として使い、メモリを読み書きしている',
        'used as an address to read or write memory');
    case 'returned':
      return pick('この値を、呼び出し元へ返している', 'returned to the caller');
    case 'overwritten':
      return pick('ここで別の値に書き換えられ、追跡はここで終わり', 'overwritten here — the trail ends');
    case 'join':
      return pick('ここは別の場所から飛んでくる合流点なので、これ以上は追えません',
        'this point can be reached from elsewhere, so the value can no longer be tracked');
    default:
      return pick('この値を読んでいる', 'reads the value');
  }
}

/* ── 制御フロー ───────────────────────────────────────────── */

export function shapeText(shape) {
  if (!shape) return '';
  switch (shape.kind) {
    case 'loop':
      return pick('繰り返し（条件が変わるまで同じ処理に戻ります）', 'a loop — it goes back until a condition changes');
    case 'if':
      return pick('条件に合ったときだけ通る道があります', 'a branch that is only taken when a condition holds');
    case 'if-else':
      return pick('条件で 2 つの道に分かれ、そのあと合流します',
        'the flow splits in two and joins again afterwards');
    case 'early-return':
      return shape.error
        ? pick('条件に合うと、異常として途中で終わります', 'on this condition it bails out as an error')
        : pick('条件に合うと、その場で呼び出し元へ帰ります', 'on this condition it returns early');
    default:
      return '';
  }
}

/* ────────────────────────────────────────────────────────────
   自動解析の読み上げ
   ──────────────────────────────────────────────────────────── */

/** 「気づいたこと」の見出し。 */
export function findingTitle(id) {
  switch (id) {
    case 'endpoint': return pick('通信先（サーバーアドレス）', 'Server endpoints');
    case 'anticheat': return pick('解析・改造の検知らしきもの', 'Anti-tamper checks');
    case 'crypto': return pick('暗号やハッシュの計算', 'Cryptography');
    case 'ads': return pick('広告の部品', 'Advertising SDKs');
    case 'purchase': return pick('課金・レシート確認', 'Purchases and receipts');
    case 'debuglog': return pick('開発中の名残（デバッグ用）', 'Left-over debug text');
    case 'path': return pick('ファイルの場所', 'File paths');
    default: return pick('気づいたこと', 'Notes');
  }
}

/** その「気づいたこと」が、なぜ手がかりになるのか。 */
export function findingWhy(id) {
  switch (id) {
    case 'endpoint':
      return pick('アプリが外部へ何を送信しているかは、ここからたどるのが最も効率的です。',
        'The quickest way to see what the app sends out.');
    case 'anticheat':
      return pick('改造や解析を見つけて止める処理かもしれません。' +
        'ゲームの動きが途中で止まるときは、この近くを見ます。',
      'These may be checks that detect tampering.');
    case 'crypto':
      return pick('通信や保存データを隠している部分の入口です。',
        'Where communication or saved data gets scrambled.');
    case 'ads':
      return pick('広告の表示に関わる部分です。ゲーム本体の処理ではありません。',
        'Advertising code — not the game logic itself.');
    case 'purchase':
      return pick('購入の確認をしている部分です。', 'Where purchases are verified.');
    case 'debuglog':
      return pick('作った人が残したメモです。処理の名前がそのまま書いてあることがあります。',
        'Notes left by the developers; often name things directly.');
    case 'path':
      return pick('データがどこに置かれるかの手がかりです。', 'Hints at where data is stored.');
    default: return '';
  }
}

/** 「注目すべき関数」に選ばれた理由。 */
export function notableReasonText(r) {
  if (!r) return '';
  const d = r.detail || {};
  switch (r.code) {
    case 'called':
      return pick(d.n + ' か所から呼ばれている', 'called from ' + d.n + ' places');
    case 'numeric': {
      const parts = [];
      if (d.mul) parts.push(pick('掛け算 ' + d.mul + ' 回', d.mul + ' multiplications'));
      if (d.div) parts.push(pick('割り算 ' + d.div + ' 回', d.div + ' divisions'));
      if (d.fmul) parts.push(pick('小数の掛け算 ' + d.fmul + ' 回', d.fmul + ' float multiplications'));
      return pick('数値の計算をしている（' + parts.join('・') + '）',
        'does arithmetic (' + parts.join(', ') + ')');
    }
    case 'readwrite':
      return pick('メモリを読んで書き戻している（読み ' + d.load + ' / 書き ' + d.store + '）',
        'reads and writes memory (' + d.load + ' loads, ' + d.store + ' stores)');
    case 'named':
      return pick('名前が残っている', 'it still has a name');
    case 'compare':
      return pick('値を ' + d.n + ' か所で比べている', 'compares values in ' + d.n + ' places');
    case 'huge': {
      const n = safeCountText(d.n);
      return pick('命令が ' + n + ' 個と大きい', 'very large (' + n + ' instructions)');
    }
    case 'recognition': {
      const pct = typeof d.confidence === 'number' && Number.isFinite(d.confidence)
        ? Math.round(Math.max(0, Math.min(1, d.confidence)) * 100) + '%'
        : null;
      return pick(
        'アプリ本体の処理と判定された' + (pct ? '（確信度 ' + pct + '）' : ''),
        'identified as application code' + (pct ? ' (' + pct + ' confidence)' : ''),
      );
    }
    default: return '';
  }
}

/** 自動解析のあとの「次の一手」。 */
export function autoStepText(s) {
  if (!s) return '';
  const d = s.detail || {};
  switch (s.code) {
    case 'open-pinned':
      return pick('「' + d.label + '」は ' + d.className + ' の ' + d.field + ' で確定しています。' +
        (d.addr ? hex(d.addr) + ' が値を書き換えている箇所なので、まずそこを開いてください'
          : 'まずその値を開き、書き換えている箇所を確認してください'),
      '“' + d.label + '” resolved to ' + d.className + '.' + d.field +
        (d.addr ? ' — open ' + hex(d.addr) + ', the place that writes it' : ''));
    case 'decide-ambiguous':
      return pick('「' + d.label + '」は ' + d.a + (d.b ? ' と ' + d.b : '') +
        ' のどちらかまで絞り込めています。両方を開いて、実際に読み書きしている場所を見比べてください。',
      '“' + d.label + '” narrowed to ' + d.a + (d.b ? ' or ' + d.b : '') + ' — compare where each is used');
    case 'open-update':
      return pick('値を書き換えている箇所（' + hex(d.addr) + (d.name ? ' / ' + trim(shortName(d.name), 32) : '') +
        '）を開き、何を増減させているか確認してください',
      'open the place that changes a value (' + hex(d.addr) + ') and see what it changes');
    case 'open-goal':
      return pick('「' + d.label + '」の最有力候補を開き、根拠を確認してください',
        'open the strongest candidate for “' + d.label + '” and check the evidence');
    case 'check-endpoint':
      return pick('通信先を確認し、アプリが何を送受信しているか調べてください',
        'look at the endpoints to see what the app talks to');
    case 'check-anticheat':
      return pick('改ざん検知と思われる処理を開き、判定条件を確認してください',
        'look at the tamper checks and see what they test');
    case 'nothing-found':
      return pick('手がかりが見つかりませんでした。文字列が暗号化・難読化されているか、' +
        '処理が別のファイルにある可能性があります。',
      'Nothing was found — the text may be obfuscated, or the logic may live in another file.');
    case 'other-binary':
      return pick('本体が別のファイルにある可能性が高いため、そちらも開いて確認してください',
        'the real logic may live in another binary — try opening that too');
    case 'verify-runtime':
      return pick('最後に実機やエミュレータで動作させ、狙った値が変わるか確認してください',
        'finally, run the app and check whether the value really changes');
    default: return '';
  }
}

/* ────────────────────────────────────────────────────────────
   特定の結果 — 「これです」と言えるか、言えないなら何が足りないか
   ──────────────────────────────────────────────────────────── */

/** 決着の言葉。ここを曖昧にすると、ツール全体が信用できなくなる。 */
export function verdictText(v) {
  switch (v) {
    case 'confirmed': return pick('確定', 'confirmed');
    case 'likely': return pick('ほぼ確実', 'very likely');
    case 'ambiguous': return pick('絞りきれていません', 'not narrowed down');
    default: return pick('見つかりませんでした', 'not found');
  }
}

/** 決着の一行説明。 */
export function verdictLead(v) {
  switch (v) {
    case 'confirmed':
      return pick('逆アセンブルレベルまで確認しました。実行時の動作・値は動的検証での確認が必要です。',
        'Checked all the way down to the instructions — this is it.');
    case 'likely':
      return pick('根拠はそろっていますが、命令での裏取りが 1 つ足りません。',
        'The evidence lines up, but one instruction-level check is missing.');
    case 'ambiguous':
      /*
       * 決め手不足の汎用文言。拮抗 (need-separation) と独立性不足
       * (need-independent-evidence) を区別しない。DSDA のように margin 45x でも
       * groups=2 で ambiguous になる場合に「拮抗している」と言うのは嘘になる。
       * どちらが足りないかは missingText の側で言う。ここは断言しないことだけ言う。
       */
      return pick('決め手が足りないため、1 つに決めていません。' +
        '何が足りないかは下の理由を見てください。',
      'Not enough decisive evidence, so nothing is being declared. See the missing reasons below.');
    default:
      return pick('この目的に当てはまる値は見つかりませんでした。',
        'No value matching this goal was found.');
  }
}

/** 確定と言えない理由。何をすれば決まるかまで書く。 */
export function missingText(code) {
  switch (code) {
    case 'need-name-evidence':
      return pick('この目的に結びつく手がかりがありません。' +
        '「ゲームの数値らしい」ことは確かめられましたが、それが探しているものだとは言えません',
      'nothing ties this to the goal you picked — it is a game value, but not provably this one');
    case 'need-verification':
      return pick('命令まで降りた裏取りがまだありません（アクセサが無いか、読めませんでした）',
        'no instruction-level confirmation yet');
    /*
     * ここは「種類」ではなく「出どころ」の話。
     * 名前・プロパティ名・クラスの担当は種類としては別だが、
     * どれも同じクラス表から読んだものなので、独立した根拠にはならない。
     */
    case 'need-independent-evidence':
      return pick('出どころの違う根拠が足りません（同じクラス表から読んだ手がかりは、' +
        'いくつ揃っても 1 つぶんとして数えます）',
      'not enough independent sources of evidence (clues read from the same class table count as one)');
    case 'need-more-evidence':
      return pick('根拠の量が足りません', 'not enough evidence overall');
    case 'unverified-rival':
      return pick('同じ名前の一致度を持つ未検証の対抗候補が残っているため、確定を保留しています',
        'an unverified rival with equal or stronger name match remains');
    case 'unverified-contender':
      return pick('未検証の有力候補が残っているため、確定を保留しています',
        'an unverified contender remains, so confirmation is withheld');
    case 'no-physical-offset':
      return pick('物理オフセットを確定できる根拠がまだありません',
        'no confirmed physical offset is available yet');
    case 'verification-budget':
      return pick('検証の上限に達したため、一部候補の詳細検証を打ち切りました',
        'verification budget was exhausted before all contenders could be checked');
    case 'need-separation':
      return pick('2 番目の候補との差が小さく、どちらとも言えません',
        'the runner-up is too close');
    case 'no-class-table':
      return pick('Objective-C のクラス表がないため、値の名前から特定できません',
        'no Objective-C class table, so fields cannot be named');
    case 'no-match':
      return pick('この目的に当てはまる名前の値がありませんでした',
        'no field name matched this goal');
    case 'no-name':
      return pick('この値の名前がバイナリに残っていません。場所と形までは確かめられましたが、' +
        'それが本当にこの目的の値かどうかは、名前からは裏付けられません',
      'this value has no name in the binary, so the match cannot be confirmed by name');
    case 'need-object-identity':
      return pick('同じ位置の値は、ほかの種類のデータにもあります。どのデータの値かは、まだ確かめられていません',
        'other kinds of data have a value at the same offset; which one this belongs to is not established');
    case 'need-text-focus':
      return pick('この処理が使う文言の多くは別の話題です。目的の言葉がたまたま混ざっているだけかもしれません',
        'most of the text this function uses is about other things, so it may only mention this in passing');
    case 'no-value-change':
      return pick('読んで計算して書き戻している場所が見つかりませんでした',
        'no read–modify–write of any value was found');
    case 'no-candidate':
      return pick('手がかりが 1 つも見つかりませんでした', 'no clue at all was found');
    case 'per-function-budget-exceeded':
      return pick('一部の関数解析が時間上限に達したため、未確認の候補が残っています',
        'some function analyses exceeded the per-function time budget, leaving unverified candidates');
    default: return '';
  }
}

/** 「×12 倍」。掛け算の効きをそのまま見せる。 */
export function factorText(factor) {
  if (!(factor > 0)) return '';
  if (factor >= 1) {
    const n = factor >= 10 ? Math.round(factor) : Math.round(factor * 10) / 10;
    return '×' + n;
  }
  const n = Math.round((1 / factor) * 10) / 10;
  return pick('÷' + n, '÷' + n);
}

/** 未校正の手設定LRを、頻度の%ではなく確信度として表示する。 */
export function probabilityText(p) {
  if (!(p >= 0)) return '';
  if (p >= 0.99) return pick('非常に高い', 'very high');
  if (p >= 0.85) return pick('高い', 'high');
  if (p >= 0.5) return pick('中程度', 'medium');
  if (p >= 0.15) return pick('低い', 'low');
  return pick('非常に低い', 'very low');
}

/**
 * 証拠 1 行ぶんの日本語。
 * evidence.js のコードだけを受け取り、ここで初めて言葉にする。
 */
export function proofText(item) {
  if (!item) return '';
  const d = item.detail || {};
  switch (item.code) {
    /* 名前 */
    case 'field-name-exact':
      return pick('クラス表に書かれている名前が「' + trim(d.name, 32) + '」そのものである',
        'the class table calls this field exactly “' + trim(d.name, 32) + '”');
    case 'field-name-strong':
      return pick('名前「' + trim(d.name, 32) + '」に、探している言葉が入っている',
        'the name “' + trim(d.name, 32) + '” contains what you are looking for');
    case 'field-name-weak':
      return pick('名前「' + trim(d.name, 32) + '」が、ゆるく当てはまる',
        'the name “' + trim(d.name, 32) + '” loosely matches');
    case 'property-name':
      return pick('プロパティの名前が一致している', 'the declared property name matches');
    case 'accessor-name':
      return pick('この値を読み書きするための専用メソッド（' +
        [d.getter, d.setter].filter(Boolean).join(' / ') + '）がある',
      'dedicated accessors exist (' + [d.getter, d.setter].filter(Boolean).join(' / ') + ')');

    /* 逆アセンブルで確かめたもの — ここが確定の決め手 */
    case 'getter-verified':
      return pick('-[' + d.className + ' ' + d.sel + '] を逆アセンブルした結果、実際にこの位置（' + hexOffset(d.offset) + '）を読み出して返していました' +
        (d.exclusive ? '（ほかの位置は参照していません）' : ''),
      '-[' + d.className + ' ' + d.sel + '] really does read offset ' + hexOffset(d.offset));
    case 'setter-verified':
      return pick('-[' + d.className + ' ' + d.sel + '] を逆アセンブルした結果、実際にこの位置（' + hexOffset(d.offset) + '）へ' +
        (d.fromArgument ? '引数の値を' : '') + '書き込んでいました',
      '-[' + d.className + ' ' + d.sel + '] really does write offset ' + hexOffset(d.offset));
    case 'access-proven':
      return pick((d.className ? d.className + ' の' : '') + 'このフィールドへの読み書きを命令および根拠付きで確認しました',
        'Verified instruction-level access to this field with provenance');
    case 'access-verified':
      if (d.source === 'cxx') return pick(
        d.className + ' のこのメンバーへの読み書きを、復元済みの命令情報で確認しました',
        'Recovered instructions access this member of ' + d.className);
      return pick(d.className + ' 自身のメソッド（' + d.sel + '）が、この位置を' +
        [d.loads ? d.loads + ' 回読み' : '', d.stores ? d.stores + ' 回書いて' : '']
          .filter(Boolean).join('、') + 'いることを命令で確認しました',
      d.className + '’s own method ' + d.sel + ' really touches this offset');
    case 'rmw-verified':
      return pick('この値を読んで計算し、同じ場所へ書き戻している命令が確認されました' +
        (d.address != null ? '（' + hex(d.address) + '）' : ''),
      'a real read–modify–write of this value exists' +
        (d.address != null ? ' at ' + hex(d.address) : ''));
    case 'guard-verified':
      return pick('この値を定数' + (d.value != null ? '（' + d.value + '）' : '') +
        'と比較して分岐している箇所がある（しきい値判定）',
      'this value is compared against a constant and branched on');

    /* 型・大きさ */
    case 'type-numeric':
      return pick('型が数値（' + typeWord(d.type) + '）で、探しているものと合う',
        'the declared type is numeric, which fits');
    case 'type-declared':
      return pick('宣言されている型が、探しているものと合う', 'the declared type fits');
    case 'type-conflict':
      return pick('型が ' + typeWord(d.type) + ' で、探しているものとは合わない',
        'the declared type does not fit what you are looking for');
    case 'storage-consistent':
      return d.measured
        ? pick('命令が読み書きしている大きさ（' + d.size + ' バイト）が、表の記載と一致した',
          'the size the instruction uses matches the table')
        : pick('大きさ（' + d.size + ' バイト）がフィールド定義と矛盾しない',
          'the declared size (' + d.size + ' bytes) is consistent with the field storage');
    case 'size-fits':
      return d.measured
        ? pick('命令が読み書きしている大きさ（' + d.size + ' バイト）が、表の記載と一致した',
          'the size the instruction uses matches the table')
        : pick('大きさが ' + d.size + ' バイトで、数を入れる値として自然',
          'the size is ' + d.size + ' bytes, natural for a number');

    /* まわり */
    case 'class-category':
      return pick('所有クラス ' + d.className + ' が、この目的に対応するコンポーネントに分類されている',
        d.className + ' is grouped into the part that handles this');
    case 'class-name':
      return pick('所有クラス名「' + trim(d.className, 32) + '」が検索語を含んでいる',
        'the owning class name matches');
    case 'sibling-fields':
      return pick('同じ ' + d.className + ' の中に、関係する値が ' + d.n + ' 個そろっている',
        d.n + ' related fields sit in the same class');
    case 'class-string':
      return pick('このクラスのメソッドが、目的に関係する文言を ' + d.n + ' 本参照している',
        'this class references ' + d.n + ' matching strings');
    case 'third-party-class':
      return pick('このクラスはアプリが組み込んだ ' + (d.vendor || '外部') +
        ' の SDK 由来であり、アプリ固有の値ではない',
      'this class belongs to the bundled ' + (d.vendor || 'third-party') +
        ' SDK, not to the game itself');
    case 'library-prefix-class':
      return pick('同じ 2〜4 文字で始まるクラスが' +
        (d.classes ? ' ' + d.classes + ' 個' : 'いくつも') +
        '存在し、外部ライブラリの可能性がある',
      (d.classes ? d.classes + ' classes' : 'many classes') +
        ' share this short uppercase prefix — it looks like a bundled library');
    case 'selector-match':
      return pick('このクラスに、目的の言葉を含むメソッドが ' + d.n + ' 個ある',
        d.n + ' methods of this class have matching names');

    /* 使われ方 */
    case 'rmw-observed':
      return pick('読んで計算して書き戻す形が見つかっている', 'a read–modify–write shape was found');
    case 'compare-observed':
      return pick('定数と比べられている', 'it is compared against a constant');
    case 'written-in-class':
      return pick('所有クラス自身がこの値へ ' + d.n + ' 回書き込んでいる',
        'the owning class writes it ' + d.n + ' times');
    case 'usage-balanced':
      return pick('読み書きの両方があり、保持される状態値として自然',
        'both reads and writes exist');
    case 'usage-none':
      return pick('この位置を読み書きしている命令が 1 つも見つからない',
        'nothing reads or writes this offset');

    /* 名前のない「場所」を特定するとき（クラス表のないアプリ） */
    case 'loc-rmw':
      return pick('この場所を読んで、計算して、同じ場所へ書き戻している命令が実在する' +
        (d.address != null ? '（' + hex(d.address) + '）' : ''),
      'a real read–modify–write of this location exists');
    case 'loc-arith':
      return pick('書き戻す前に演算を挟んでおり、値の増減処理そのものを示す',
        'arithmetic happens before the write-back');
    case 'loc-guard':
      return pick('同じ処理の中で、定数' + (d.value != null ? '（' + d.value + '）' : '') +
        'と比べて分岐している', 'the same routine compares against a constant');
    case 'loc-in-goal-fn':
      return pick('目的に関係する文言を参照している処理' +
        (d.name ? '（' + trim(shortName(d.name), 28) + '）' : '') + 'の中にある',
      'it sits inside a routine that references matching text');
    case 'loc-shared':
      return pick(d.n + ' 個の処理が、同じこの場所を扱っている',
        d.n + ' routines all use this same location');
    case 'loc-size':
      return pick('大きさが ' + d.size + ' バイトで、数を入れる値として自然',
        'the size is ' + d.size + ' bytes, natural for a number');
    case 'loc-not-stack':
      return pick('スタックの一時領域ではなく、オブジェクト上に保持され続ける領域',
        'not a stack temporary — a value the object keeps');

    /* ふるまいから値を名指しするとき（名前も文言も残っていないアプリ） */
    case 'loc-damage-source':
      return pick('コード全体で ' + (d.usedAsAmount || 0) + ' か所、' +
        '別のオブジェクトの値を減らすための量として使われている' +
        (d.scaled ? '（倍率つき）' : ''),
      'used in ' + (d.usedAsAmount || 0) + ' places as the amount subtracted ' +
        'from another object’s value' + (d.scaled ? ', with a multiplier' : ''));
    case 'loc-resource-drain':
      return pick('別のオブジェクトから ' + (d.decreases || 0) + ' か所で減らされ、' +
        (d.increases || 0) + ' か所で増える' + (d.clamped ? '。0 未満にならないよう止めている' : ''),
      'decreased in ' + (d.decreases || 0) + ' places by other objects and increased in ' +
        (d.increases || 0) + (d.clamped ? ', and held at zero' : ''));
    case 'loc-self-resource':
      return pick('同一オブジェクト内のみで ' + (d.decreases || 0) + ' か所減少し、' +
        (d.increases || 0) + ' か所増加している（外部から減らされる値ではない）',
      'goes down in ' + (d.decreases || 0) + ' places and up in ' + (d.increases || 0) +
        ', always within its own object');
    case 'loc-container-head':
      return pick('先頭寄りのオフセットで、かつ小さな構造体内でのみ出現する（C++ コンテナの要素数や参照カウンタの可能性が高い）',
      'a low offset that only ever appears in small objects — likely a C++ container header');
    case 'loc-role-conflict':
      return pick('同じ領域が「減らされる側」と「減らす量の側」のどちらにも解釈でき、一意には判定できない',
      'this same location reads both as the value being drained and as the amount doing ' +
        'the draining — neither role can be claimed');

    /* 形から立てた候補を、命令まで降りて確かめたもの */
    case 'loc-drain-verified': {
      const fromPos = d.from && d.from.disp != null ? plainOffset(d.from.disp) : '';
      return pick('逆アセンブルで確認済み: 別オブジェクトの値' +
        (fromPos ? '（' + fromPos + '）' : '') +
        'のぶんだけこの領域を増減し、同じ場所へ書き戻している' +
        (d.n > 1 ? '（同じ形が ' + d.n + ' 個の処理にある）' : ''),
      'checked in the instructions: another object’s field' +
        (fromPos ? ' (' + fromPos + ')' : '') +
        ' is what this location is changed by' +
        (d.n > 1 ? ', in ' + d.n + ' separate routines' : ''));
    }
    case 'loc-amount-verified':
      return pick('逆アセンブルで確認済み: この領域の値が、他の値を減らす量として使用されている' +
        (d.address != null ? '（' + hex(d.address) + '）' : ''),
      'checked in the instructions: this value is used as the amount subtracted elsewhere');
    case 'loc-clamp-verified':
      return pick('逆アセンブルで確認済み: 書き戻す前に下限でクランプしている' +
        (d.address != null ? '（' + hex(d.address) + '）' : '') + '（残量として扱われている）',
      'checked in the instructions: the value is held at its floor before being written back');
    case 'loc-capped-by-field': {
      const capPos = plainOffset(d.cap);
      return pick('逆アセンブルで確認済み: 上限が別の値（同一オブジェクトの' +
        (capPos ? ' ' + capPos : '別項目') + '）で決まっている（「現在値」と「上限値」の組）',
      'checked in the instructions: the ceiling comes from another field' +
        (capPos ? ' (' + capPos + ')' : '') +
        ' — a current/maximum pair, which money and score never have');
    }
    case 'loc-counter-verified':
      return pick('確認した ' + (d.n || 0) + ' か所のうち ' + (d.byOne || 0) +
        ' か所が 1 ずつの増減で、外部由来の量はなかった（回数・フレーム数などのカウンタの可能性が高い）',
      (d.byOne || 0) + ' of ' + (d.n || 0) + ' checked places move by exactly 1, and none ' +
        'takes its amount from elsewhere — a counter, not a quantity');
    case 'loc-unverified':
      return pick('構造からは候補に挙がりましたが、' + (d.tried || 0) + ' 個の処理を確認してもこの領域を書き換える命令は見つかりませんでした',
      'the shape suggested it, but opening ' + (d.tried || 0) +
        ' routines found nothing that writes it');

    /* 処理を特定するとき */
    case 'fn-name-exact':
      return pick('処理の名前「' + trim(shortName(d.name), 40) + '」が、目的そのものを指している',
        'the function name “' + trim(shortName(d.name), 40) + '” names the goal itself');
    case 'fn-name-match':
      return pick('処理の名前が目的の言葉を含む', 'the function name matches');
    case 'fn-selector':
      return pick('メソッド名「' + trim(d.sel, 32) + '」が目的の言葉を含む',
        'the selector “' + trim(d.sel, 32) + '” matches');
    case 'fn-string-ref':
      return pick('目的に関係する文言を、この処理が実際に参照している',
        'this function really references matching text');
    case 'fn-state-key':
      return d.writes
        ? pick('「' + trim(d.key, 28) + '」という名前で保存・送信される値を書き換えている' +
          (d.writers ? '（書き換える処理は ' + d.writers + ' 個）' : ''),
        'it writes the value saved or sent as “' + trim(d.key, 28) + '”' +
          (d.writers ? ' (' + d.writers + (d.writers === 1 ? ' function writes it)' : ' functions write it)') : ''))
        : pick('「' + trim(d.key, 28) + '」という名前で保存・送信される値を扱っている',
          'it uses the value saved or sent as “' + trim(d.key, 28) + '”');
    case 'fn-field-label':
      return reasonText({ code:'field-label', detail:d });
    case 'fn-value-form':
      return valueForm(d);
    case 'fn-countdown':
      return pick('保存された時間を減らして0と比べている（何の時間かは未確認）',
        'it counts a stored time down and compares it with zero (which time is unverified)');
    case 'fn-string-exclusive':
      // PR #10307 (tests/ui/result-evidence.test.mjs): the answer must quote the same record as the evidence list.
      return pick('「' + evidenceExcerpt(d.text, 30, d.term) + '」を参照しているのは、' +
        (d.of ? d.of.toLocaleString() + ' 個の処理のうち' : '') +
        (d.users === 1 ? 'この処理だけ' : 'この処理を含む ' + d.users + ' 個だけ'),
      'of ' + (d.of ? d.of.toLocaleString() + ' functions, ' : '') +
        (d.users === 1 ? 'only this one' : 'only ' + d.users) +
        ' references “' + evidenceExcerpt(d.text, 30, d.term) + '”');
    case 'fn-formula-verified':
      return pick('その文言が書いている計算式の ' + d.value +
        ' が、この処理の命令の中に即値として ' + d.count + ' 個ある',
      'the constant ' + d.value + ' from that text appears ' + d.count +
        ' times as an immediate in this function');
    case 'fn-formula-imm-match':
      return pick('計算式の即値 ' + (d.value ?? '') + ' がこの処理の命令に現れる',
        'an immediate value ' + (d.value ?? '') + ' from the formula appears in this function');
    case 'fn-callee-candidate':
      return pick('この処理が呼んでいる関数が目的の候補に含まれている',
        'a callee of this function is among the candidate targets');
    case 'semantic-ir-proof':
      return pick('意味解析 IR によりこの処理の振る舞いが裏付けられている',
        'semantic IR analysis confirms this function behaviour');
    case 'semantic-ir-observation':
      return pick('意味解析 IR で関連する観測結果が得られている',
        'semantic IR analysis recorded a supporting observation');
    case 'runtime-field-verified':
      return pick('実行時の観測により対象フィールドへのアクセスが確認された',
        'runtime observation confirmed access to the target field');
    case 'runtime-branch-verified':
      return pick('実行時の観測により対象分岐の到達が確認された',
        'runtime observation confirmed the target branch');
    case 'fn-touches-field':
      return pick('特定した値（' + d.className + '.' + d.name + '）を、この処理が実際に読んでいる',
        'this function really reads the field that was identified');
    case 'fn-writes-field':
      return d.className
        ? pick('特定した値（' + d.className + '.' + d.name + '）を、この処理が実際に書き換えている',
          'this function really writes the field that was identified')
        : pick('自分が持っている値へ ' + d.n + ' 回書き込んでいる',
          'it writes its own fields ' + d.n + ' times');
    case 'fn-store-observed':
      return pick('オブジェクト領域への書き込み命令が ' + (d.n ?? 0) + ' 回ある',
        'it performs ' + (d.n ?? 0) + ' non-stack store(s)');
    case 'fn-shape-site': {
      const off = d.offset != null ? hexOffset(d.offset) : '';
      return pick(
        (off ? 'オフセット ' + off + ' の' : '') + '目的に合致する値更新パターンを含む処理である',
        'contains a value-update shape site matching the goal' + (off ? ' at ' + off : ''));
    }
    case 'fn-field-rmw': {
      const n = Number.isFinite(d.count) ? d.count : (Number.isFinite(d.n) ? d.n : 1);
      return pick('オブジェクトの値を読み出して計算し書き戻す処理（RMW）が ' + n + ' か所ある',
        'performs ' + n + ' object-field read-modify-write update(s)');
    }
    case 'fn-field-rmw-clamped': {
      const n = Number.isFinite(d.count) ? d.count : (Number.isFinite(d.n) ? d.n : 1);
      return pick('上下限チェック（クランプ）付きでオブジェクトの値を更新する処理が ' + n + ' か所ある',
        'performs ' + n + ' clamped object-field read-modify-write update(s)');
    }
    case 'fn-crypto-bitwise': {
      const n = Number.isFinite(d.bitwiseCount) ? d.bitwiseCount : (Number.isFinite(d.n) ? d.n : 0);
      return pick(
        (d.hasXorLoop ? 'XOR を含む繰り返し演算と' : '') + '高密度なビット演算（' + n + ' 命令）が観測された',
        'shows high-density bitwise operations (' + n + ' instructions' + (d.hasXorLoop ? ', including an XOR loop' : '') + ')');
    }
    case 'fn-crypto-hw-insn': {
      const n = Number.isFinite(d.hwCryptoCount) ? d.hwCryptoCount : (Number.isFinite(d.n) ? d.n : 1);
      return pick('ハードウェア暗号命令（AES / SHA 等）を ' + n + ' 回実行している',
        'executes ' + n + ' hardware cryptographic instruction(s)');
    }
    case 'fn-crypto-const': {
      const algo = d.name || d.algo || '';
      return pick(
        (algo ? algo + ' の' : '') + '暗号アルゴリズム固有の定数テーブルを参照している',
        'references a cryptographic constant table' + (algo ? ' (' + algo + ')' : ''));
    }
    case 'fn-owner-class':
      return pick('この処理を持っているクラスの名前が目的に合う', 'the owning class name fits');
    case 'fn-numeric': {
      const n = d.n ?? ((d.mul || 0) + (d.div || 0) + (d.fmul || 0) + (d.farith || 0));
      return pick('中で ' + n + ' 回の掛け算・割り算をしている',
        'it does ' + n + ' multiplications or divisions');
    }
    case 'fn-called-often':
      return pick('多数の箇所から呼ばれている', 'it is called from many places');
    case 'fn-too-large':
      return pick('大きすぎて、目的の計算そのものとは考えにくい',
        'it is too large to be the calculation itself');
    case 'fn-caller-match':
      return pick('目的に合う名前の処理から呼ばれている', 'it is called by a matching function');
    case 'fn-callee-match':
      return pick('目的に合う名前の処理を呼んでいる', 'it calls a matching function');
    case 'fn-va-locality-core':
      return pick('目的に合う薄いラッパー関数の近傍（同一ライブラリ領域）にある中核処理候補',
        'core function candidate in the same linked-library address neighborhood as a matching thin wrapper');
    default: return '';
  }
}

function hexOffset(v) {
  const n = safeBigInt(v);
  if (n == null) return '';
  return (n < 0n ? '-0x' : '+0x') + (n < 0n ? -n : n).toString(16).toUpperCase();
}

/* ────────────────────────────────────────────────────────────
   関数の役割を名指しする（role.js → 日本語）
   ────────────────────────────────────────────────────────────

   `sub_100A3C0` と出た瞬間に読む人は止まる。命令の説明をいくら足しても
   「で、これは何の処理なの？」には答えていないため。ここはその 1 行を作る。

       ［機能］を ［動作］する処理
        🎒 アイテム・所持品   1 増やす

   言い切れないところは必ず言い切らない。機能が分からなければ機能を省き、
   値の名前が読めなければ場所で呼ぶ。埋めない。                             */

/** 機能（目的）の呼び名。goals.js の語彙をそのまま使う。 */
export function topicLabel(id) {
  const g = goalById(id);
  return g ? pick(g.ja, g.en) : null;
}

/** 機能の絵文字。一覧で目に留まるように。 */
export function topicIcon(id) {
  const g = goalById(id);
  return g && g.icon ? g.icon : '';
}

/*
 * 機能の名前を「を◯◯する」の目的語に置くための言い換え。
 *
 * 目的の名前は「何を調べたいですか？」の見出し用に付けてあるので、
 * そのまま目的語にすると日本語が壊れる（「ダメージ計算を減らす処理」）。
 * 壊れるものだけ、値としての呼び名を持たせる。書いていないものは元のまま。
 */
const TOPIC_OBJECT = {
  damage: ['ダメージの値', 'the damage value'],
  gacha: ['ガチャの値', 'the gacha value'],
  purchase: ['課金の値', 'the purchase value'],
  login: ['ログインの値', 'the login value'],
  network: ['通信の値', 'the network value'],
  save: ['セーブデータ', 'the save data'],
  anticheat: ['改造検知の値', 'the anti-cheat value'],
};

/** 「を◯◯する」の目的語に置ける形の機能名。 */
function topicObject(id) {
  const o = typeof id === "string" && Object.hasOwn(TOPIC_OBJECT, id) ? TOPIC_OBJECT[id] : null;
  return o ? pick(o[0], o[1]) : topicLabel(id);
}

/** 数の言い方。1000000 のような即値は 10 進のままだと読めないので添える。 */
function amountText(amount) {
  if (amount == null) return null;
  const n = safeBigInt(amount);
  if (n == null) {
    if (typeof amount === 'number') return Number.isFinite(amount) ? String(amount) : null;
    const text = String(amount).trim();
    return text || null;
  }
  const abs = n < 0n ? -n : n;
  if (abs >= 4096n) {
    const hexStr = '0x' + abs.toString(16).toUpperCase();
    return pick(n.toString() + '（' + hexStr + '）', n.toString() + ' (' + hexStr + ')');
  }
  return n.toString();
}

/**
 * 動作を、目的語の後ろに置ける形で。
 *   increase + 1  →  「1 増やす」
 *   send          →  「サーバーへ送る」
 */
export function actionPhrase(action, amount) {
  const n = amountText(amount);
  switch (action) {
    case 'increase':
      return n ? pick(n + ' 増やす', 'increase by ' + n) : pick('計算した値だけ増やす', 'increase');
    case 'decrease':
      return n ? pick(n + ' 減らす', 'decrease by ' + n) : pick('計算した値だけ減らす', 'decrease');
    case 'compute':
      /*
       * 命令 1 つではなく、式の連なりから決まる動作。
       * 「計算する」で終わらせると何も言っていないので、
       * 呼ぶ側（fnRoleTitle）が段数と中身を必ず添える。
       */
      return pick('1 つの数に計算しあげる', 'compute into a single number');
    case 'scale':
      return n ? pick(n + ' 倍にする', 'multiply by ' + n) : pick('掛け算で増やす', 'multiply');
    case 'shrink':
      return n ? pick(n + ' で割る', 'divide by ' + n) : pick('割り算で減らす', 'divide');
    case 'set':
      return n ? pick(n + ' にする', 'set to ' + n) : pick('別の値に入れ替える', 'replace');
    case 'get': return pick('読み出して返す', 'read it and return it');
    case 'clear': return pick('0 に戻す', 'reset to zero');
    case 'flag': return pick('フラグを設定・解除', 'set or clear a flag');
    case 'swap': return pick('条件によって入れ替える', 'swap depending on a condition');
    case 'check': return pick('しきい値と比べて判定する', 'compare against a threshold');
    case 'save': return pick('端末に保存する', 'save to the device');
    case 'load': return pick('端末から読み出す', 'load from the device');
    case 'send': return pick('サーバーとやり取りする', 'talk to a server');
    case 'show': return pick('画面に出す', 'show on screen');
    case 'make': return pick('新しく作る', 'create');
    case 'dispatch': return pick('ほかの処理へ振り分ける', 'hand off to other routines');
    default: return null;
  }
}

/**
 * 動作を名詞で。値を触らない処理（保存・通信・判定…）の言い方に使う。
 *
 * 「セーブ・保存を端末に保存する処理」では日本語として読めない。
 * 目的語のない動作は「〜に関わる処理（保存）」の形にする。
 */
function actionNoun(action) {
  switch (action) {
    case 'check': return pick('判定', 'a check');
    case 'save': return pick('端末への保存', 'saving to the device');
    case 'load': return pick('端末からの読み出し', 'loading from the device');
    case 'send': return pick('サーバーとの通信', 'talking to a server');
    case 'show': return pick('画面への表示', 'showing something on screen');
    case 'make': return pick('オブジェクトの生成', 'creating an object');
    case 'dispatch': return pick('呼び出しの振り分け', 'handing off to other routines');
    default: return null;
  }
}

/** 「±1」のような、一覧に置ける最短の言い方。 */
function actionMark(role) {
  const n = role.amount != null ? amountText(role.amount) : null;
  switch (role.action) {
    case 'increase': return n ? '+' + n : pick('増加', 'up');
    case 'decrease': return n ? '−' + n : pick('減少', 'down');
    case 'scale': return n ? '×' + n : pick('倍増', 'scale');
    case 'shrink': return n ? '÷' + n : pick('縮小', 'shrink');
    case 'clear': return pick('0 化', 'reset');
    case 'set': return n ? '=' + n : pick('代入', 'set');
    default: return actionPhrase(role.action, role.amount) || '';
  }
}

/** 何を触っているか。名前が読めなければ場所で呼ぶ（分かるふりをしない）。 */
export function fnRoleSubject(role, withClass = true) {
  const s = role && role.subject;
  if (!s) return null;
  if (s.kind === 'field' && s.name) {
    return fieldName({ plain: s.plain || s.name, name: s.name, className: s.className }, withClass);
  }
  if (s.kind === 'local') {
    return pick('この関数の中だけで使う一時的な値', 'a temporary value inside this function');
  }
  if (s.kind === 'location') {
    const at = hexOffset(s.disp);
    return at
      ? pick('オブジェクトの ' + at + ' にある値', 'the value at ' + at + ' of the object')
      : pick('オブジェクトの中の値', 'a value inside the object');
  }
  return null;
}

/**
 * この関数の名前。1 行でこれだけ読めば用が足りる、という形にする。
 *   「🎒 アイテム・所持品を 1 増やす処理」
 *   「ItemManager の count を 1 増やす処理」（機能まで言えないとき）
 */
export function fnRoleTitle(role, { icon = true } = {}) {
  if (!role) return '';
  const verb = actionPhrase(role.action, role.amount);
  if (!verb) {
    return pick('何をする処理かは名指しできませんでした',
      'what this routine is for could not be named');
  }

  /*
   * 計算そのものが主題の関数。
   *
   * 「攻撃力を計算する処理」だけでは、この関数と、攻撃力を 1 回読むだけの
   * 関数の区別が付かない。復元できた段数を必ず添える —
   * 「17 段の倍率を掛けあわせて 1 つの数を出す」は、この関数にしか当てはまらない。
   */
  if (role.subject && role.subject.kind === 'computed') {
    const n = role.subject.steps || 0;
    const topic0 = role.topicSettled !== false ? topicLabel(role.topic) : null;
    const of = topic0 ? pick(topicObject(role.topic) + 'を', topicObject(role.topic)) : '';
    const mark0 = icon && topic0 ? (topicIcon(role.topic) + ' ') : '';
    return pick(
      mark0 + of + '元の値から ' + n + ' 段の計算で 1 つの数に組み立てる処理',
      mark0 + 'a routine that builds ' + (of || 'a value') + ' through ' + n + ' calculation steps');
  }
  /*
   * 機能が 1 つに決まっていなければ、機能を名乗らない。
   * 「アイテムかスコアか決まっていない」ときに片方だけ書くと、すぐ下に並ぶ根拠と
   * 食い違った見出しになる。動作と場所は決まっているので、そちらで名乗る。
   */
  const settled = role.topicSettled !== false;
  const topic = settled ? topicLabel(role.topic) : null;
  const mark = icon && topic ? (topicIcon(role.topic) + ' ') : '';

  /*
   * 値を触っていない処理は、目的語がない。「セーブ・保存を端末に保存する処理」
   * とは書けないので、機能を主語に立てて、動作は括弧で添える。
   */
  const noun = actionNoun(role.action);
  if ((!role.subject || role.subject.kind === 'none') && noun) {
    if (!topic) return pick(verb + '処理', 'a routine that will ' + verb);
    return pick(mark + topic + 'に関わる処理（' + noun + '）',
      mark + 'a routine for ' + topic + ' (' + noun + ')');
  }

  const head = topic ? topicObject(role.topic) : fnRoleSubject(role);
  if (!head) return pick(verb + '処理', 'a routine that will ' + verb);
  return pick(mark + head + 'を' + verb + '処理',
    mark + 'a routine that will ' + verb + ' ' + head);
}

/** 一覧の行に添える最短の札。「🎒 アイテム +1」 */
export function fnRoleShort(role) {
  if (!role || role.action === 'unknown') return '';
  const topic = role.topicSettled !== false ? topicLabel(role.topic) : null;
  const mark = actionMark(role);
  if (topic) return (topicIcon(role.topic) + ' ' + topic + (mark ? ' ' + mark : '')).trim();
  const subject = fnRoleSubject(role, false);
  if (subject) return (subject + (mark ? ' ' + mark : '')).trim();
  return mark;
}

/**
 * 「変えているのは、この値です」の 1 行。
 * 型と位置まで添える。ここまで出せば、実際に触りにいける。
 */
export function fnRoleTargetLine(role) {
  const s = role && role.subject;
  if (!s || s.kind === 'none') return null;
  const where = fnRoleSubject(role);
  if (!where) return null;
  const type = s.type ? typeWord(s.type) : null;
  /*
   * 名前が読めないときの呼び名は、それ自体が「オブジェクトの +0x20 にある値」。
   * そこへ「先頭から +0x20」を足すと、同じことを 2 回言うことになる。
   */
  const offsetText = (s.disp != null && s.kind === 'field') ? hexOffset(s.disp) : '';
  const at = offsetText
    ? pick('先頭から ' + offsetText, offsetText + ' from the start') : null;
  const tail = [type, at].filter(Boolean).join(pick('・', ', '));
  if (role.action === 'get') {
    return pick('読み出しているのは ' + where + (tail ? '（' + tail + '）' : '') + 'です。',
      'What it reads is ' + where + (tail ? ' (' + tail + ')' : '') + '.');
  }
  return pick('変えているのは ' + where + (tail ? '（' + tail + '）' : '') + 'です。',
    'What it changes is ' + where + (tail ? ' (' + tail + ')' : '') + '.');
}

/** 名指しの確からしさを、言い切らない日本語で。 */
export function fnRoleLead(role) {
  if (!role) return '';
  switch (role.verdict) {
    case 'confirmed':
      return pick('この関数が何をする処理かは、命令まで降りて確かめました。',
        'What this routine does was confirmed down at the instruction level.');
    case 'likely':
      return pick('ここまでは言えます。ただし、決め手が 1 つ足りません。',
        'This much can be said, but one decisive piece is missing.');
    case 'ambiguous':
      return pick('読み方が 2 通り以上あり、1 つに決めていません。' +
        '決めつけるより、両方を見てもらった方が確実です。',
      'There is more than one reading, so nothing is being declared.');
    default:
      return pick('この関数が何の処理かは、名指しできませんでした。手がかりが足りません。',
        'This routine could not be named — not enough clues.');
  }
}

/**
 * 機能が決まらなかったときに、何と何で迷っているのかを出す。
 * 「決まりませんでした」だけで終わらせると、次に何を見ればいいか分からない。
 */
export function fnRoleTopicLine(role) {
  if (!role || !role.topic) return null;
  const mine = topicLabel(role.topic);
  if (!mine) return null;
  if (role.topicSettled !== false) {
    return pick('アプリの機能でいうと ' + topicIcon(role.topic) + ' ' + mine + ' の担当です。',
      'In the app, this belongs to ' + mine + '.');
  }
  const rival = topicLabel(role.rivalTopic);
  if (!rival) {
    return pick('アプリのどの機能かは、手がかりが割れていて決めていません（' + mine + ' の可能性）。',
      'Which part of the app this belongs to is not settled (possibly ' + mine + ').');
  }
  return pick('アプリの機能は ' + topicIcon(role.topic) + ' ' + mine + ' か ' +
    topicIcon(role.rivalTopic) + ' ' + rival + ' のどちらかです。手がかりが割れているので、' +
    '1 つには決めていません。',
  'This belongs either to ' + mine + ' or ' + rival + ' — the clues are split, so neither is declared.');
}

/** ほかの読み方（2 番目の候補）。決まらなかったときに必ず出す。 */
export function fnRoleAlternative(role) {
  const r = role && role.runnerUp;
  if (!r) return null;
  const verb = actionPhrase(r.action, r.amount);
  const head = (r.topic ? topicObject(r.topic) : null) || fnRoleSubject({ subject: r.subject });
  if (!verb || !head) return null;
  return pick('もう 1 つの読み方: ' + head + 'を' + verb + '処理（' +
    probabilityText(r.probability) + '）',
  'another reading: a routine that will ' + verb + ' ' + head +
    ' (' + probabilityText(r.probability) + ')');
}

/**
 * 「なぜそう言えるのか」1 行ぶん。
 * role.js の証拠コードだけを受け取り、ここで初めて言葉にする。
 */
export function roleProofText(item) {
  if (!item) return '';
  const d = item.detail || {};
  switch (item.code) {
    case 'role-formula-verified':
      /*
       * このツールでいちばん強い証拠。何が起きたのかを、言葉を惜しまずに書く。
       * 「一致しました」だけでは、読む人は何と何が一致したのか分からない。
       */
      return pick(
        '開発者が書き残した計算式と、命令から復元した計算式が、' + (d.distinct || 0) +
        ' 種類の数まで一致しました' +
        (d.texts && d.texts.length ? '（例:「' + trim(d.texts[0], 40) + '」）' : '') +
        '。文言と命令列という独立した情報源が一致しています。',
        'the formula written by the developer and the formula recovered from the instructions ' +
        'agree on ' + (d.distinct || 0) + ' distinct numbers');
    case 'role-chain-verified':
      return pick('1 本の値を ' + (d.steps || 0) + ' 段にわたって加工する連鎖を、すべて計算式まで復元できました。',
      'a single value is transformed ' + (d.steps || 0) + ' times, and every step was recovered as an expression');
    case 'role-step-labelled':
      return pick(`加工の ${(d.n || 0)} か所で、その直前に開発者が書いた文言を組み立てています${(d.texts && d.texts.length ? '（例:「' + trim(d.texts[0], 28) + '」）' : '')}。`,
      (d.n || 0) + ' of the steps build a developer-written message right before running');
    case 'role-verb-rmw':
      return pick('この値を読み、計算して同じ場所へ書き戻す命令が実在します' +
        (d.address != null ? '（' + hex(d.address) + '）' : '') + '。ここが値を変更する箇所です。',
      'a real read–modify–write exists' + (d.address != null ? ' at ' + hex(d.address) : ''));
    case 'role-verb-imm':
      return pick('増減量が命令に直接記述されている（' + (d.imm != null ? d.imm.toString() : '?') + '）ため、変化量まで読み取れます。',
      'the amount is written straight into the instruction (' + (d.imm != null ? d.imm.toString() : '?') + ')');
    case 'role-verb-api': {
      const apiLabel = apiShort(d.api);
      return apiLabel
        ? pick(apiLabel + ' にあたる処理を実際に呼び出しています。',
          'it really calls something that does: ' + apiLabel)
        : pick('外部の処理を実際に呼んでいる', 'it really calls an external routine');
    }
    case 'role-verb-shape':
      return pick('命令の形（比較・分岐・値転送）が、この動作と一致しています。',
        'the instruction shape fits this action');
    case 'role-verb-selector':
      return pick(d.kind === 'read'
        ? 'Objective-C のメソッド名「' + trim(d.selector, 36) + '」が、この値を読む getter であることを示しています。'
        : 'Objective-C のメソッド名「' + trim(d.selector, 36) + '」が、この値へ書き込む setter であることを示しています。',
      d.kind === 'read'
        ? 'the Objective-C selector “' + trim(d.selector, 36) + '” declares a getter for this value'
        : 'the Objective-C selector “' + trim(d.selector, 36) + '” declares a setter for this value');
    case 'role-accessor-metadata':
      return pick(`Objective-C のクラス表で「${trim(d.selector, 36)}」が「${trim(d.field, 32)}」のアクセサとして宣言されています${(d.className ? '（' + trim(d.className, 30) + '）' : '')}。`,
      'Objective-C metadata declares “' + trim(d.selector, 36) + '” as an accessor for “' +
        trim(d.field, 32) + '”' + (d.className ? ' on ' + trim(d.className, 30) : ''));
    case 'role-verb-accessor':
      return pick(d.kind === 'read'
        ? `この値を読んでそのまま返す命令が実在します${(d.address != null ? '（' + hex(d.address) + '）' : '')}。`
        : `渡された値をこの場所へそのまま書き込む命令が実在します${(d.address != null ? '（' + hex(d.address) + '）' : '')}。`,
      d.kind === 'read'
        ? 'a real load of this value is returned as-is'
        : 'a real store puts the argument straight into this place');
    case 'role-accessor-match':
      return pick('Objective-C のメソッド名「' + trim(d.selector, 36) + '」が示す対象と、' +
        '実際に読み書きしている self の「' + trim(d.field, 32) + '」が一致しています。',
      'the Objective-C selector “' + trim(d.selector, 36) + '” names the same self field that the instructions access');
    case 'role-verb-none':
      return pick('値を読んで書き戻す箇所が見つからないため、値を加工する処理とは言えません。',
      'no read–modify–write was found, so this is not a routine that changes a value');
    case 'field-name-exact-spelling':
      return pick('入力された名前と、この値の名前が綴りまで完全に一致しています（' +
        trim(d.name, 40) + '）。',
      'the name you typed matches this field’s exact spelling (' + trim(d.name, 40) + ')');
    case 'field-name-exact-normalized':
      return pick('入力された名前と、この値の名前が正規化後に完全に一致しています（' +
        trim(d.name, 40) + '）。',
      'the name you typed matches this field’s normalized name (' + trim(d.name, 40) + ')');
    case 'field-name-asked':
      return pick('入力された名前と、この値の名前が完全に一致しています（' +
        trim(d.name, 40) + '）。',
      'the name you typed is exactly this field’s name (' + trim(d.name, 40) + ')');
    case 'field-name-contains':
      return pick('入力された語句が、この値の名前にそのままの並びで含まれています（' +
        trim(d.name, 40) + '）。',
      'what you typed appears verbatim in this field’s name (' + trim(d.name, 40) + ')');
    case 'field-name-words':
      return pick('入力された複数の語句が、すべてこの値の名前に含まれています（' +
        trim(d.name, 40) + '）。',
      'all words you typed are present in this field’s name (' + trim(d.name, 40) + ')');
    case 'role-subject-field': {
      const isRead = d.kind === 'read';
      return pick((isRead ? '読み出している値の名前が「' : '書き換えている値の名前が「') + trim(d.name, 32) + '」で、' +
        '探している機能の言葉（' + trim(d.term, 16) + '）が入っている',
      (isRead ? 'the field it reads is called “' : 'the field it writes is called “') + trim(d.name, 32) + '”, which contains “' + trim(d.term, 16) + '”');
    }
    case 'role-subject-prop':
      return pick('宣言されたプロパティ名も一致しています。', 'the declared property name matches too');
    case 'role-subject-unnamed':
      return pick('アクセスしている値の名前がバイナリに残っていません（位置は特定済みです）。',
        'the value it touches has no name left in the binary');
    case 'role-topic-name':
      return pick('関数名「' + trim(shortName(d.text), 40) + '」そのものが、この機能を指しています。',
        'the function name “' + trim(shortName(d.text), 40) + '” itself points at this feature');
    case 'role-topic-selector':
      return pick('メソッド名「' + trim(d.text, 32) + '」が、この機能を指しています（開発者が付けた名前）。',
      'the method name “' + trim(d.text, 32) + '” points at this feature');
    case 'role-topic-string':
      return pick('この関数が「' + trim(d.text, 28) + '」という文字列を実際に参照しています。',
        'it really references the text “' + trim(d.text, 28) + '”');
    case 'role-topic-class':
      return pick('所属クラス名「' + trim(d.text, 28) + '」が、この機能の担当であることを示しています。',
        'the owning class “' + trim(d.text, 28) + '” belongs to this feature');
    case 'role-topic-callee':
      return pick('この機能に関連する処理「' + trim(shortName(d.text), 28) + '」を呼び出しています。',
        'it calls “' + trim(shortName(d.text), 28) + '”, whose name matches this feature');
    case 'role-topic-caller':
      return pick('この機能に関連する処理「' + trim(shortName(d.text), 28) + '」から呼ばれています。',
        'it is called from “' + trim(shortName(d.text), 28) + '”, whose name matches this feature');
    case 'role-topic-agree':
      return pick('独立した ' + (d.sources || 0) + ' 種類の手がかり（名前・文字列・呼び出し関係）が、そろって同じ機能を指しています。',
      (d.sources || 0) + ' independent kinds of clue all point at the same feature');
    case 'role-topic-conflict':
      return pick('別の機能を指す手がかりも同程度あり、この機能だとは断定できません。',
        'clues pointing at other features are just as strong');
    default:
      return proofText(item);
  }
}

/** 名指しできなかった理由。何をすれば決まるかまで書く。 */
export function roleMissingText(code) {
  switch (code) {
    case 'role-no-topic':
      return pick('どの機能に属するかを示す手がかり（文字列・メソッド名・クラス名）がこの関数にありません。処理内容は分かっても、用途までは断定できません。',
      'nothing says which part of the app this belongs to');
    case 'role-no-field-name':
      return pick('アクセスしている値の名前がバイナリに残っていません。位置（オブジェクト先頭からのオフセット）は確認できましたが、名称は不明です。',
      'the value it touches has no name in the binary — only its offset is known');
    case 'role-not-disassembled':
      return pick('一覧表示用の簡易解析のため、命令レベルまでは解析していません。関数を開くと命令まで確認して詳細に表示します。',
      'this is only a preview from the index — open the function to confirm at instruction level');
    case 'role-topic-unsettled':
      return pick('機能の手がかりが複数に分かれています。大きな関数は多くの文字列を参照するため、呼び出し元をたどると用途を絞り込めます。',
      'the clues about which part of the app this belongs to are split');
    case 'role-no-clue':
      return pick('手がかりが見つかりませんでした。', 'no clue at all was found');
    case 'role-no-formula':
      return pick('計算内容の式は復元できましたが、その意味を裏付ける文字列がありません。式は読めても用途は未確認です。',
      'the arithmetic was recovered, but nothing in the function says what it is for');
    default:
      return missingText(code);
  }
}

/* ────────────────────────────────────────────────────────────
   復元した計算を、日本語にする（comprehend.js の出力）
   ────────────────────────────────────────────────────────────

   ここで気をつけるのは 1 つだけ。式そのものは訳さない。
   `result = result * (x + 100) / 100` は、言葉に開くと必ず長くなるし、
   読む人が確かめたいのは式の形そのものなので、式は式のまま見せる。
   言葉で補うのは「この式が全体の中でどういう役割か」だけにする。 */

/** 復元した処理の 1 行見出し。 */
export function comprehensionHeadline(c) {
  const h = c && c.headline;
  if (!h) return null;
  switch (h.code) {
    case 'cm-formula':
      return pick(
        '1 本の値を ' + h.steps + ' 段の計算で組み立てています。しかも、' +
        'その計算式を開発者自身が文言として書き残していて（' + h.distinct + ' 種類の数が一致）、' +
        '命令から復元した式と食い違いがありません。',
        'It builds one value through ' + h.steps + ' calculation steps, and the developer’s own ' +
        'written formulas agree with the recovered arithmetic on ' + h.distinct + ' distinct numbers.');
    case 'cm-pipeline':
      return pick(
        '1 本の値を ' + h.steps + ' 段にわたって作り変えています。' +
        'うち ' + h.scales + ' 段は倍率の掛け合わせです。',
        'It transforms one value through ' + h.steps + ' steps, ' +
        h.scales + ' of which are scaling.');
    case 'cm-carry':
      return pick('1 本の値を ' + h.steps + ' 回作り変えて持ち回っています。',
        'It carries one value and reworks it ' + h.steps + ' times.');
    case 'cm-returns':
      return pick('計算した結果をそのまま呼び出し元へ返しています。',
        'It returns the value it computes.');
    case 'cm-store':
      return pick('計算した結果を 1 か所へ書き込んでいます。', 'It writes the value it computes to one place.');
    default:
      return null;
  }
}

/** 工程 1 つの説明（式そのものは呼び出し側が添える）。 */
export function stepNote(step) {
  const s = step && step.shape;
  if (!s) return null;
  switch (s.kind) {
    case 'scale': {
      const m = s.muls && s.muls.length;
      const d = s.divs && s.divs.length;
      if (m && d) return pick('倍率を掛けてから割り戻しています（百分率の適用）。', 'applies a percentage');
      if (m) return pick('倍率を掛けています。', 'multiplies');
      return pick('割っています。', 'divides');
    }
    case 'offset':
      return s.sign > 0 ? pick('計算した量を足しています。', 'adds a computed amount')
        : pick('計算した量を引いています。', 'subtracts a computed amount');
    case 'clamp':
      return pick('上限か下限で止めています。', 'clamps the value');
    default:
      return pick('この段は式の形が素直ではないため、そのまま出しています。',
        'this step does not reduce to a simple form');
  }
}

/** 積算値の行き先。 */
export function sinkText(sink) {
  if (!sink) return null;
  switch (sink.kind) {
    case 'store':
      return pick('作った値は、そのままメモリへ書き込まれます。', 'the value is written to memory');
    case 'argument':
      return pick('作った値は、' + (sink.name ? '「' + shortName(sink.name) + '」' : 'ほかの処理') +
        ' の ' + (sink.index + 1) + ' 番目の引数として渡されます。',
      'the value is passed as argument ' + (sink.index + 1) +
        (sink.name ? ' to ' + shortName(sink.name) : ''));
    case 'return':
      return pick('作った値が、そのまま戻り値になります。', 'the value becomes the return value');
    case 'clamped':
      return sink.certain
        ? pick('最後に上限・下限で止めています。', 'it is finally clamped')
        : pick('最後に上限・下限で止めているように見えます（分岐の合流をまたぐので、' +
          '同じ値かどうかまでは確かめていません）。',
        'it looks clamped at the end, but the value could not be followed across a join');
    case 'ambiguous': {
      const candidates = Array.isArray(sink.candidates) ? sink.candidates : [];
      const names = uniq(candidates.map((c) => (c && c.name ? trim(shortName(c.name), 28) : null)).filter(Boolean)).slice(0, 2);
      if (names.length) {
        return pick(
          '作った値の行き先は条件によって複数に分かれます（候補: 「' + names.join('」「') + '」など）。',
          'the computed value can flow to multiple destinations depending on the branch (e.g. ' + names.join(', ') + ')');
      }
      if (candidates.length > 1) {
        return pick(
          '作った値の行き先は条件によって ' + candidates.length + ' 通りに分かれるため、1 つには絞れません。',
          'the computed value has ' + candidates.length + ' possible destinations depending on the branch');
      }
      return pick(
        '作った値が使われずに終わるルートもあるため、最終的な行き先を 1 つに特定できません。',
        'some paths finish without using the computed value, so its final destination is ambiguous');
    }
    default:
      return null;
  }
}

/* ── ビューア用のオーバーレイ ──────────────────────────────── */

/**
 * 行番号 → 表示情報。ビューアはこれを引くだけで、解析は一切しない。
 * 言語を切り替えたら作り直す（モデル自体は作り直さない）。
 */
export function buildOverlay(model) {
  const map = new Map();
  if (!model) return map;
  for (const b of model.semantic) {
    const title = blockTitle(b);
    const rows = b.instructions.map((i) => i.row);
    for (const row of rows) {
      map.set(row, {
        role: b.role,
        index: b.index,
        title: row === b.startRow ? title : '',
        pos: rows.length === 1 ? 'only' : (row === b.startRow ? 'first' : (row === b.endRow ? 'last' : 'mid')),
        level: b.level,
      });
    }
  }
  return map;
}

/* ── 「で、この処理は何をしているのか」（purpose.js の読み上げ） ──
 *
 * 一覧の 1 行に入る長さで、**命令で確かめられることだけ**を言う。
 * ここでいちばん避けたいのは「数値計算をしています」のような、
 * どの関数にも当てはまる文。それは読む人の手がかりを 1 つも増やさない。 */

/** 「+0x4C（4 バイト）」。名前が分かっているならそちらを優先する。 */
function placeShort(c) {
  if (!c) return '';
  if (c.field && c.field.name) return fieldName(c.field, false);
  const at = c.disp != null ? hexOffset(c.disp) : pick('位置不明', 'unknown offset');
  const size = c.size ? pick('（' + c.size + ' バイト）', ' (' + c.size + ' bytes)') : '';
  return pick('オブジェクトの ' + at + size, 'this object’s ' + at + size);
}

/** 「別のオブジェクトの +0xA18 の値」「1」「呼んだ先が決めた値」。 */
function amountShort(a, base) {
  if (!a) return '';
  switch (a.kind) {
    case 'imm':
      return a.value != null ? String(a.value) : '';
    case 'field': {
      const pos = plainOffset(a.disp);
      return a.base && base && a.base !== base
        ? pick('別のオブジェクトの値' + (pos ? '（' + pos + '）' : ''),
          'another object’s field' + (pos ? ' (' + pos + ')' : ''))
        : pick('同じオブジェクトの別の値' + (pos ? '（' + pos + '）' : ''),
          'this object’s own field' + (pos ? ' (' + pos + ')' : ''));
    }
    case 'call':
      return a.name
        ? pick(trim(shortName(a.name), 24) + ' が返した値', 'what ' + trim(shortName(a.name), 24) + ' returned')
        : pick('呼んだ先が決めた値', 'a value another routine worked out');
    case 'arg':
      return pick('呼び出し元から渡された値', 'a value handed in by the caller');
    case 'stack':
      return pick('その場で計算した値', 'a value worked out on the spot');
    case 'computed':
      return pick('計算した値', 'a computed value');
    default: return '';
  }
}

const SHIFT_OPS = new Set(['lsl', 'lsr', 'asr']);

function safeShiftFactor(v) {
  if (v == null) return null;
  if (typeof v !== 'bigint' && !Number.isSafeInteger(v)) return null;
  const imm = BigInt(v);
  if (imm < 0n || imm > 53n) return null;
  return (1n << imm).toString();
}

function resolveShiftInfo(c) {
  if (!c || (c.work !== 'scale' && c.work !== 'shrink')) return { isShift: false, factor: null };
  if (!c.amount || c.amount.kind !== 'imm') return { isShift: false, factor: null };
  let op = c.amount.op;
  if (op == null && Array.isArray(c.ops)) {
    for (let i = c.ops.length - 1; i >= 0; i--) {
      const o = c.ops[i];
      if ((c.work === 'scale' && o === 'lsl') ||
          (c.work === 'shrink' && (o === 'lsr' || o === 'asr'))) {
        op = o;
        break;
      }
    }
  }
  if (!SHIFT_OPS.has(op)) return { isShift: false, factor: null };
  return { isShift: true, factor: safeShiftFactor(c.amount.value) };
}

const WORK_VERB = {
  drain: ['減らす', 'takes away'],
  feed: ['増やす', 'adds to'],
  decrease: ['減らす', 'decreases'],
  increase: ['増やす', 'increases'],
  scale: ['倍率を掛ける', 'scales'],
  shrink: ['割り算で減らす', 'divides'],
  set: ['入れる', 'sets'],
  clear: ['0 にする', 'clears'],
  read: ['読み出す', 'reads'],
};

/** 変更 1 件を、そのまま読み上げる。 */
export function changeText(c) {
  if (!c) return '';
  const verb = (typeof c.work === "string" && Object.hasOwn(WORK_VERB, c.work) ? WORK_VERB[c.work] : null) || WORK_VERB.set;
  const place = placeShort(c);
  const amt = amountShort(c.amount, c.base);
  const tail = [];
  if (c.cappedBy) {
    const capAt = hexOffset(c.cappedBy.disp);
    tail.push(capAt
      ? pick('上限は ' + capAt + ' の値', 'capped by ' + capAt)
      : pick('別の値で上限止め', 'capped by another value'));
  }
  if (c.clamped) {
    tail.push(pick('下限で止める', 'held at its floor'));
  }
  if (c.n > 1) tail.push(pick('同じ形が ' + c.n + ' か所', c.n + ' places'));
  const note = tail.length ? pick('（' + tail.join('・') + '）', ' (' + tail.join(', ') + ')') : '';

  if (c.work === 'read') return pick(place + 'を読み出す' + note, 'reads ' + place + note);
  if (c.work === 'clear') {
    return pick(place + 'を 0 にする' + note, 'clears ' + place + note);
  }
  if (c.work === 'set') {
    return amt && c.amount?.sourceOnLeft !== false
      ? pick(place + 'に ' + amt + ' を入れる' + note, 'puts ' + amt + ' into ' + place + note)
      : pick(place + 'を書き換える' + note, 'writes ' + place + note);
  }
  if (c.work === 'scale') {
    const shift = resolveShiftInfo(c);
    if (shift.isShift) {
      return shift.factor
        ? pick(place + 'を ' + shift.factor + ' 倍にする' + note, 'multiplies ' + place + ' by ' + shift.factor + note)
        : pick(place + 'に倍率を掛ける' + note, 'scales ' + place + note);
    }
    if (!amt) return pick(place + 'に倍率を掛ける' + note, 'scales ' + place + note);
    if (c.amount && c.amount.kind === 'imm') {
      return pick(place + 'を ' + amt + ' 倍にする' + note, 'multiplies ' + place + ' by ' + amt + note);
    }
    return pick(place + 'に ' + amt + ' を掛ける' + note, 'multiplies ' + place + ' by ' + amt + note);
  }
  if (c.work === 'shrink') {
    const shift = resolveShiftInfo(c);
    if (shift.isShift) {
      return shift.factor
        ? pick(place + 'を ' + shift.factor + ' で割る' + note, 'divides ' + place + ' by ' + shift.factor + note)
        : pick(place + 'を割り算で減らす' + note, 'divides ' + place + note);
    }
    if (!amt) return pick(place + 'を割り算で減らす' + note, 'divides ' + place + note);
    return pick(place + 'を ' + amt + ' で割る' + note, 'divides ' + place + ' by ' + amt + note);
  }
  if (!amt) return pick(place + 'を' + pick(verb[0], verb[1]) + note, verb[1] + ' ' + place + note);
  return pick(place + 'を、' + amt + ' ぶん' + verb[0] + note,
    verb[1] + ' ' + place + ' by ' + amt + note);
}

/**
 * 関数 1 つを 1 行で。命令から確かめられることが無ければ空文字を返す（埋めない）。
 * @param {{ headline?: { code?: string, change?: unknown, n?: number, texts?: Array<{ text?: string }> } | null } | null} purpose describePurpose の結果
 */
export function purposeText(purpose) {
  if (!purpose || !purpose.headline) return '';
  const h = purpose.headline;
  switch (h.code) {
    case 'work-change':
      return changeText(h.change);
    case 'work-accessor':
      return pick(placeShort(h.change) + 'を読んで返すだけの処理',
        'just reads ' + placeShort(h.change) + ' and returns it');
    case 'work-format': {
      const n = Number(h.n || 0);
      const sample = h.texts && h.texts[0] && h.texts[0].text ? trim(h.texts[0].text, 22) : '';
      const jaDetail = sample
        ? (n > 1 ? '（「' + sample + '」など ' + n + ' 本）' : '（「' + sample + '」）')
        : (n > 0 ? '（' + n + ' 本）' : '');
      const enCount = n === 1 ? '1 format string' : (n + ' format strings');
      return pick('文言に値を差し込んで文を組み立てる処理' + jaDetail,
        'builds text by filling values into ' + enCount);
    }
    case 'work-fill':
      return pick('並びを最後まで回して、値を詰めていく処理（繰り返し ' + (h.loops ?? 0) + ' か所）',
        'walks a list and fills values in (' + (h.loops ?? 0) + ' loops)');
    case 'work-dispatch':
      return pick('自分では値を変えず、ほかの処理へ渡すだけ（' + (h.calls ?? 0) + ' 回の呼び出し）',
        'changes nothing itself — hands off to other routines (' + (h.calls ?? 0) + ' calls)');
    case 'work-too-big': {
      const n = Number(h.n || 0).toLocaleString();
      return pick('1 つの処理と呼ぶには大きすぎる（' + n + ' 命令・' +
        (h.calls ?? 0) + ' 回の呼び出し）— 複数の処理がまとめて埋め込まれている',
      'too large to be one routine (' + n + ' instructions) — ' +
        'several routines were inlined together');
    }
    case 'work-check':
      return pick('決まった数と比べて分かれるだけの処理（分岐 ' + (h.n ?? 0) + ' 個）',
        'only compares against constants and branches (' + (h.n ?? 0) + ' branches)');
    default: return '';
  }
}

/**
 * 初心者向け「ここを書き換えると何が起きるか」の 1 文プレビュー。
 * Semantic Block / 命令オブジェクト / 種別文字列のいずれでも受け取れる。
 */
export function patchImpactPreview(target) {
  if (!target) {
    return pick(
      'この箇所を書き換えると、処理の流れや計算結果が変わる可能性があります。',
      'Changing this spot may alter control flow or computed results.');
  }
  const kind = typeof target === 'string'
    ? target.toLowerCase()
    : String(target.kind || target.role || target.category || '').toLowerCase();
  const mn = typeof target === 'object' ? String(target.mnemonic || target.mn || '').toLowerCase() : '';
  const isCondBranch = Boolean(target.isConditional) ||
    kind === ROLE.CONDITION_CHECK ||
    kind === 'conditional-branch' ||
    kind === 'branch' ||
    kind === 'compare' ||
    /^(b\.|cbz|cbnz|tbz|tbnz|cmp|cmn|tst|fcmp)/.test(mn);
  if (isCondBranch) {
    return pick(
      '条件を常に通過させると、このチェックをスキップできます。',
      'Forcing this condition to always pass skips this check.');
  }
  const isRet = Boolean(target.isReturn) ||
    kind === ROLE.RETURN_VALUE ||
    kind === ROLE.FUNCTION_EXIT ||
    kind === 'return' ||
    kind === 'return-value' ||
    /^ret/.test(mn);
  if (isRet) {
    return pick(
      '戻り値を固定すると、呼び出し元から常に成功または失敗（決まった値）として扱われます。',
      'Fixing the return value makes callers always treat it as a constant success/failure or number.');
  }
  const isWrite = kind === ROLE.MEMORY_WRITE ||
    kind === 'write' ||
    kind === 'store' ||
    /^(str|stp|stur|stlr|stxr)/.test(mn);
  if (isWrite) {
    return pick(
      '保存する値や書き込み処理を書き換えると、記録される数値（HP・所持金・フラグなど）が変わります。',
      'Changing the stored value or write alters the number or flag saved in memory.');
  }
  const isArith = kind === ROLE.VALUE_CALCULATION ||
    kind === 'arithmetic' ||
    kind === 'compute' ||
    kind === 'arith' ||
    /^(add|adds|sub|subs|mul|madd|msub|sdiv|udiv|fadd|fsub|fmul|fdiv|lsl|lsr|asr)/.test(mn);
  if (isArith) {
    return pick(
      '計算結果や使う数値を変えると、ダメージや残量などの増減が変わります。',
      'Changing this calculation alters the resulting increase or decrease.');
  }
  const isCall = Boolean(target.isCall) ||
    kind === ROLE.FUNCTION_CALL ||
    kind === 'call' ||
    /^(bl|blr)$/.test(mn);
  if (isCall) {
    return pick(
      'この呼び出しをスキップすると、呼び出し先の処理（チェック・保存・通信など）が実行されなくなります。',
      'Skipping this call disables the target routine (such as a check, save, or network request).');
  }
  const isLoop = kind === ROLE.LOOP || kind === 'loop';
  if (isLoop) {
    return pick(
      '繰り返しの条件を変えると、処理の回数や終了タイミングが変わります。',
      'Changing the loop condition alters how many times this routine repeats.');
  }
  const isRead = kind === ROLE.MEMORY_READ || kind === 'read' || kind === 'load' || /^(ldr|ldp|ldur|ldar)/.test(mn);
  if (isRead) {
    return pick(
      '読み込む値を別の定数に差し替えると、このあとの判定や計算の元データが変わります。',
      'Replacing the loaded value with a constant changes the input to later checks or math.');
  }
  return pick(
    'この箇所を書き換えると、処理の流れや計算結果が変わる可能性があります。',
    'Changing this spot may alter control flow or computed results.');
}
