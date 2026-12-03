# WO-5: 大きなバイナリのメモリと範囲読み出し

対象: リード 1 体 + サブエージェント 10 体。期間の目安 3〜4 週。
上位の文書: `docs/HEX_ROADMAP_V3.md`（以下「ロードマップ」）。§0.3、§3、§5、§6 を先に読むこと。
WO-4（worker、`WorkBudget`）と組む。バイト列を worker に渡す形（§5.2）は WO-4 の L3 と 1 週目に決める。

---

## 0. あなた（WO-5 リード）への依頼

```text
あなたは rhgrive3/hex-ida の「大きなバイナリの読み込みとメモリ」の責任者（リード）です。
10 体のサブエージェントを使い、この作業書の段 A → B → C → D を完了させてください。

目標:
  1. 170 MB 級のバイナリを、iPad の Safari で開ける。メモリの最大を「ファイルの大きさの約 15 倍」から
     「ファイルの大きさ + 決まった上限」に下げる。
  2. ファイル全体を 1 回で読む（file.arrayBuffer()）のをやめ、必要な範囲だけを読む（範囲読み出し）。
  3. 大きさで機能を黙って切らない（64 MiB で ObjC の解決を飛ばす、など）。切るときは理由コードを出す。
  4. 壊れた / 悪意のあるバイナリで、落ちない・止まらない・メモリを使い切らない（fuzz）。

最初に読むもの: docs/HEX_ROADMAP_V3.md、js/app.js の読み込みと復元の部分、js/backend.js、
js/binary/**（Mach-O / ELF / dyld shared cache）、js/bytesource/**、js/platform/worker.js、
js/analysis/apple/**、cpp/src/binary/image_store.*、tools/fetch-large-fixtures.mjs。

あなたの持ち物はロードマップ §5 の「WO-5」の行です。
```

---

## 1. 今の状態（確認済み）

- 170 MB のバイナリを開くと、Node で 36〜48 秒、メモリはファイルの約 15 倍（監査 D の計測。ロードマップ §8 の `auditD/bench*.mjs`）。iPad の Safari では、タブのメモリの上限で落ちる大きさ。
- 大きさで機能を黙って切る所:
  - `js/app.js:1415`: ファイルが 64 MiB を超えると、ObjC のメソッドの解決（`resolveStrippedObjcMethods`）を**黙って**飛ばす。そのうえ、64 MiB 以下ではファイル全体を `file.arrayBuffer()` で読み直す（2 回目のコピー）。
  - `js/metadata/provider.js:72`（`maxBytesScanned` 64 MiB）、`js/platform/worker.js:21`（SHA-256 64 MiB）、`:500`（DWARF の先読み 64 MiB）など。
- ファイル全体を読む所: `.arrayBuffer()` が 35 か所、`fileBytes` の使用が 148 か所（`js/` の中）。
- 範囲読み出しの部品はある: `js/platform/worker.js:382` の `ranges: { pageSize: 64 KiB, maxPageSize: 2 MiB, maxCachedBytes: 64 MiB, maxReads: 4096 }`、`js/bytesource/{cached,node,strings}.js`。ただし使う所と使わない所が混在する。
- C++ 側: `cpp/src/binary/image_store.{hpp,cpp}`（WASM の中のイメージの保存）。WASM のメモリ上限は 64 MiB（ロードマップ WO-1 F-g とも関係）。
- 大きなバイナリのテスト: `npm run fixtures:large`（`tools/fetch-large-fixtures.mjs`）で 3 つ（YWP 63 MB、bainary-test 46 MB、battlecats 28 MB）。170 MB 級は CI に無い。

---

## 2. 目標と受け入れ（数字は exact SHA の CI で）

| ID | 目標 | 受け入れ |
|---|---|---|
| B1 | メモリ | 170 MB 級で、メモリの最大（RSS / JS ヒープ + ArrayBuffer）が「ファイルの大きさ + 256 MiB」以下。今の約 15 倍から |
| B2 | 時間 | 170 MB 級で、最初の画面（関数の一覧）が出るまで Node で 10 秒以下。全部の解析は WO-4 の worker で背景で |
| B3 | 全体読みをやめる | `file.arrayBuffer()` でファイル全体を読む所が 1 か所だけ（ハッシュなど本当に全体が要る所。それも範囲で順に読む）。`fileBytes` 全体を持ち回る所が 0 |
| B4 | 黙って切らない | 大きさの上限で機能を飛ばす所は、すべて理由コード（`recordFallback('<feature>:size-limit')` と結果の `reasons[]`）を出す。64 MiB の ObjC の件は、範囲読み出しで**上限そのものを消す** |
| B5 | 壊れたバイナリ | fuzz（Mach-O / ELF / fat / dyld shared cache のヘッダとロードコマンドを壊す）を 1 晩（決まった回数）走らせて、例外で落ちない・作業量の上限で止まる・メモリが上限内 |
| B6 | Safari | iPad の Safari（Playwright の WebKit + iPad の設定）で、`Blob.slice()` の範囲読み出しが動く。メモリの最大を B1 と同じく測る |
| B7 | CI | 大きなバイナリの lane（`nightly` + 手動）で、B1、B2、B5 を毎回測って artifact に出す |

---

## 3. 段とレーン

| 段 | 期間 | 中身 |
|---|---|---|
| A | 1 週 | 測る（どこでメモリを使っているか）。範囲読み出しの 1 つの API（RangeReader）を決める |
| B | 1〜2 週 | 全体読みを RangeReader に置き換える。ObjC の 64 MiB を消す |
| C | 2〜3 週 | ページのキャッシュ、WASM 側の ImageStore、worker への渡し方（WO-4 と） |
| D | 3〜4 週 | fuzz、Safari、CI の lane、理由コードの見直し |

### 3.1 レーン（10 体）

| レーン | 段 | 中身 | 触るファイル |
|---|---|---|---|
| L1 | A | メモリの計測: 170 / 132 / 57 MB 級のバイナリで、段ごと（読み込み、Mach-O の解析、シンボル、ObjC、Swift、関数の一覧、プログラムの索引）のメモリの増え方。`--heap-snapshot` で大きなものの持ち主を特定 | `tools/perf/large-binary-memory.mjs`（新規） |
| L2 | A | RangeReader の API と実装（ブラウザの `Blob.slice`、Node の `fs.read`、メモリ上の Uint8Array） | `js/bytesource/**` |
| L3 | B | ObjC の解決を RangeReader で（`js/app.js:1415` の 64 MiB を消す） | `js/analysis/apple/**`、`js/app.js` の該当の部分 |
| L4 | B | Mach-O / fat / dyld shared cache の読み込みを RangeReader で | `js/binary/macho*.js`、`js/binary/dyld*.js` |
| L5 | B | ELF の読み込みを RangeReader で | `js/binary/elf*.js` |
| L6 | B | Swift のメタデータ、文字列の走査（`js/scan-*.js`）、`js/names.js`、`js/chained.js` を RangeReader で | 同 |
| L7 | C | ページのキャッシュ（LRU、上限はバイトで）と、worker への渡し方（WO-4 と） | `js/cache/**`、`js/platform/worker.js` |
| L8 | C | WASM 側の ImageStore: 全体のコピーではなく、必要な範囲（関数のバイト、セクション）だけを WASM のメモリに入れる | `cpp/src/binary/image_store.*`、`js/analysis/wasm-input-builder.js` |
| L9 | D | fuzz（決定的な乱数、決まった回数、作業量の上限）と、壊れたバイナリの最小化 | `tests/fuzz/**`（新規。登録表 `wo5.json`） |
| L10 | D | Safari の計測、CI の lane、`tools/fetch-large-fixtures.mjs` に 170 MB 級を足す、理由コードの見直し（B4） | `tools/fetch-large-fixtures.mjs`、`tests/perf/large-binary*.mjs` |

---

## 4. 段 A の仕様

### 4.1 計測（L1）

- 入力: `fixtures:large` の 3 つ + 170 MB 級（L10 が足すまでは、手元にあるものを使い、出どころと SHA-256 を記録）。
- 測るもの: 段ごとの `process.memoryUsage()`（`rss`、`heapUsed`、`arrayBuffers`、`external`）、時間（報告だけ）。
- 大きなものの持ち主: ヒープのスナップショットで、上位 20 個の保持者（retainer）を一覧にする。予想: ファイル全体の Uint8Array の複数のコピー（読み込み、ObjC の 2 回目、worker への複製）、関数ごとのオブジェクト（数十万個）、文字列の表。
- 結果を `docs/work-orders/state/wo5-memory-baseline.md` に（表と、どこを直すかの順番）。**直す順番は、この表の大きい順**に決める。

### 4.2 RangeReader（L2）

```js
// js/bytesource/range-reader.js
export class RangeReader {
  static fromBlob(blob, opts)          // ブラウザ。blob.slice(start, end).arrayBuffer()
  static fromFileHandle(fh, size, opts) // Node。fs.read
  static fromBytes(u8)                  // テスト用。コピーしない
  get size()                            // BigInt ではなく Number（2^53 まで）。それを超えるファイルは理由コードで拒否
  async read(offset, length, { signal, budget } = {})  // → Uint8Array（キャッシュのページの部分 view か、新しいコピー）
  async readU32LE(offset) / readU64LE(offset) / readCString(offset, maxLen)
  view(offset, length)                  // 同期。キャッシュにある範囲だけ。無ければ null（呼び手は await read を使う）
  stats()                               // { reads, bytesRead, cacheHits, cachedBytes }
}
```

- 範囲の外の読み取りは、例外ではなく**理由コード付きのエラーの値**（`{ ok: false, reason: 'out-of-range' }`）か、決めた例外の型 `RangeError`（呼び手が理由コードに変える）。どちらかに統一する（リードが決める）。
- 同期の解析コードが多い（`fileBytes[i]` のように読む）。全部を `await` にするのは大きすぎる。そこで:
  1. 解析の前に、必要な範囲（ヘッダ、ロードコマンド、セクションの一覧）を先に `read` してキャッシュに入れ、
  2. 解析の中では `view()`（同期）を使う。`view()` が `null` なら、その段を `partial` と理由コードで終える（黙って空にしない）。
- `js/platform/worker.js:382` の今の範囲読み出し、`js/bytesource/cached.js` と一つにまとめる（重複させない）。

---

## 5. 段 B / C の仕様

### 5.1 置き換え（L3〜L6）

- 置き換えの順番は L1 の表の大きい順。
- `fileBytes` を引数で持ち回る関数は、`reader`（RangeReader）を受け取るように変える。**同じ関数の 2 つの版を作らない**（古い版を残すと、両方を直すことになる）。呼び手を全部移す。
- `js/app.js:1415` の ObjC の解決: `resolveStrippedObjcMethods` が使うのは `__objc_*` のセクションと、メソッドの表が指す範囲だけ。セクションの範囲を先に読んで、ファイル全体を読まない。64 MiB の条件を消す。
- 置き換えた所ごとに、前と後で**解析の結果がバイト一致**することを、`fixtures:large` の 3 つで確かめる（関数の一覧、シンボル、ObjC のメソッド、文字列の数とハッシュ）。

### 5.2 ページのキャッシュと worker（L7、WO-4 と）

- キャッシュ: ページ 64 KiB（大きな連続の読み取りは 2 MiB まで）、上限はバイト（既定 64 MiB、iPad は 32 MiB）、LRU。
- worker へ: ブラウザでは `File` / `Blob` をそのまま worker に送る（`postMessage` で Blob はコピーされず、参照が渡る）。worker の中で自分の RangeReader を作る。Node では、ファイルのパスかファイル ハンドルを渡す。**バイト列の全体を worker にコピーしない**。
- メイン スレッドと worker が同じ範囲を読む場合は、それぞれのキャッシュで良い（共有のために `SharedArrayBuffer` を使わない。WO-4 の落とし穴と同じ）。

### 5.3 ImageStore（L8）

- 今の WASM への渡し方（`wasm-input-builder.js`）を読み、何を WASM のメモリにコピーしているかを書く。
- 必要な範囲だけを入れる: デコンパイルなら関数のバイト（と、参照する定数の範囲。rodata の slice。WO-1 の F-h と組む）。セクション全体が要る解析（文字列の走査など）は、区切って順に渡す（作業量で区切る）。
- WASM のメモリの上限（64 MiB）を超えない。超える入力は理由コードで `partial`。

---

## 6. 段 D の仕様

### 6.1 fuzz（L9）

- 入力: `fixtures:large` と小さなテスト用のバイナリ。壊し方: ヘッダの数（`ncmds`、`sizeofcmds`、セクションの数）を大きく / 0 / 負に、オフセットを範囲外に、循環（ロードコマンドが自分を指す）、fat のアーキテクチャの重なり、chained fixups の無限の鎖、文字列の終わりが無い。
- 乱数: seed 固定（決定的）。回数を決める（PR の lane では 500 回、nightly では 50,000 回）。
- 判定: 例外（理由コードの無いもの）が 0、作業量の上限で必ず止まる（`WorkBudget`）、メモリが上限内。見つかったら、最小の入力に縮めて `tests/fuzz/corpus/` に入れ、回帰テストにする。
- C++ 側（WASM の Mach-O / ELF の読み取り）も、同じ入力で `cpp/tests/` の native テストから叩く（sanitize で）。C++ のファイルが `cpp/src/decompiler/**` なら WO-1 に頼む。

### 6.2 Safari（L10）

- Playwright の WebKit + `devices['iPad Pro 11']`。`Blob.slice` の読み取りが、大きなファイルで順に動くか。メモリは WebKit では測れる値が少ないので、`performance.memory` が無い場合は、読み込みの前後のページのクラッシュの有無と、`stats()` の `cachedBytes` で代える。実機の測り方を文書に書く（実機は人の作業）。

### 6.3 CI の lane（L10）

- `.github/workflows/large-binary.yml`（ファイルの追加は WO-2 経由）: `fixtures:large` を取り、B1 / B2 / B5 を測って artifact に出す。前回より悪くなったら失敗。`nightly` と手動。
- 170 MB 級を `tools/fetch-large-fixtures.mjs` に足す（再配布できるものに限る。取り方と SHA-256）。

### 6.4 理由コードの見直し（L10）

- `js/` の大きさの上限（`64 * 1024 * 1024` など）を全部一覧にし、それぞれ (a) 範囲読み出しで消せる、(b) 本当に要る上限（例: BinExport の出力の大きさ）で理由コードを出す、(c) 黙って切っている → (b) にする、に分ける。

---

## 7. 落とし穴

- **結果を変えない**: 範囲読み出しへの置き換えは、解析の結果を変えてはいけない。前と後のバイト一致を、置き換えごとに確かめる。
- `BigInt` と `Number`: オフセットに `BigInt` を使う所と `Number` の所が混ざっている。RangeReader は Number（2^53 まで）。境界で変換を 1 か所にする。
- 非同期にすると、読み込みの順番が変わり、結果の順番が変わることがある。結果はアドレス順に並べてから返す。
- Safari の `Blob.slice().arrayBuffer()` は、たくさん並列に呼ぶと遅い / メモリを使う。並列の数を決める（例 4）。
- 大きなバイナリの CI は時間がかかる。PR の lane には入れない（`nightly`）。PR では小さなバイナリの fuzz（500 回）だけ。
- 他の WO の持ち物（`js/app.js` の読み込み以外の部分、`js/platform/worker.js` は WO-5 だが worker の連鎖は WO-2）を触るときは、持ち主に知らせる。

---

## 8. WO-5 の受け入れ（全部）

- B1〜B7 が満たされている（exact SHA の CI の artifact と run ID を台帳に）。
- 置き換えの前と後で、`fixtures:large` の 3 つの解析の結果がバイト一致（関数、シンボル、ObjC、文字列）。
- `js/app.js` の 64 MiB の ObjC の条件が消えている。大きさの上限は、すべて理由コードを出す。
- WO-5 のテストが全部 `tests/registry/wo5.json` にある。黙って捨てる `catch` の WO-5 の分が基準値より減っている。

---

## 9. サブエージェントに渡すヘッダ

```text
あなたは hex-ida の大きなバイナリの読み込みとメモリの担当です。リードから 1 つのレーンだけを受け取ります。
- ファイル全体を読まない（file.arrayBuffer()、fileBytes の持ち回り）。js/bytesource/range-reader.js の RangeReader を使う。
- 置き換えの前と後で、解析の結果がバイト一致することを fixtures:large で確かめる（npm run fixtures:large）。
- 大きさの上限で機能を黙って切らない。切るときは recordFallback('<feature>:size-limit') と結果の reasons[]。
- 時計で止めない。WorkBudget を使う。SharedArrayBuffer に頼らない。大きなバイト列を postMessage でコピーしない。
- 触ってよいファイルはリードが指定したものだけ。
- テストは tests/registry/wo5.json に登録する。確認を消さない・緩めない。
- 報告: コミット SHA、変更したファイル、走らせたコマンドと結果（メモリ、時間、一致の確認）、わかっている不足。
```
