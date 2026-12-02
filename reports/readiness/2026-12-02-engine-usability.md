# Hex — エンジンと使い勝手の点検（2026-12-02, main `a12b433`）

対象：デコンパイル品質の 9 件（`hex-next-steps-2026-12-01.md` のプロンプト 1〜9）**以外**。
ライセンス、セキュリティ、法務は対象外。

## 1. 結論

**まだ「IDA の代わりに毎日使える」レベルではありません。** 理由は次の 3 つです。

1. **main の CI が 2026-09-05 から一度も緑になっていません。** 壊れても気づけない状態でした。
2. **普通のバイナリで、目に見えるバグがありました。** デバッグ情報つきの ELF で関数を開くと、コードではなく `.debug_info` のバイトが出ていました。
3. **エンジンに、まだ直していない弱い部分があります**（第 4 章）。

このブランチで、1 と 2 の原因の大部分を直しました（第 3 章）。

## 2. 調べたこと

| 調べたこと | 方法 |
|---|---|
| main の CI | `invariant-gates.yml` の履歴（120 Run）と、失敗したジョブのログ |
| 失敗したテスト | ローカルで同じ lane を実行（Playwright の chromium/webkit、clang-18、全履歴を用意） |
| 使い勝手 | 本物の Chromium でアプリを開いて操作（開く → 探す → 関数 → 疑似コード → 名前の変更 → コメント → 参照 → グラフ → 開き直す） |
| エンジンのレビュー | Sonnet 5.5（high）で 3 本並行（C++ デコンパイラ、バイナリローダ、JS↔WASM 境界）。指摘は自分で確かめてから直しました |

## 3. 直したこと

| # | 問題 | 影響 | 原因 | 直し方 |
|---|---|---|---|---|
| 1 | 関数を開くと `.debug_info` のバイトが出る | **デバッグ情報つきの ELF すべて**。Explorer から関数を開けない | `.debug_*` などの読み込まれないセクションが「アドレス 0 から」の領域になり、アドレスで探すと `.text` より先に見つかる | `js/binary/region-lookup.js` を追加。読み込まれる領域を先に選ぶ。10 か所の探し方を置きかえ |
| 2 | `$d is not inside a mapped executable section` の警告 | **普通の AArch64 ELF すべて**（60/60）。毎回トーストとバナーが出て、partial 扱い | `.rodata` や `.comment` の `$d`（データの印）を異常とみなしていた | 実行できないセクションの `$d` は正常として扱う（60 → 0） |
| 3 | `.tbss` の警告 | TLS を使うバイナリ（24/160） | `.tbss`（TLS の 0 埋めの型）が PT_LOAD と重なるのを異常とみなしていた | `SHF_TLS` の NOBITS は警告しない（領域にはしない、は今までどおり）（24 → 0） |
| 4 | arm64e の chained fixup を半分の歩幅で読む | **新しい Xcode の arm64e Mach-O**（形式 9 / 12）。import と rebase の場所がずれる | 歩幅を 4 にしていた。Apple の `fixup-chains.h` では 9 と 12 は 8 | `macho-dyld.js` と `chained.js` の 2 か所を直す。まちがった期待値のテストを仕様に合わせた |
| 5 | 正式なエンジンの結果に「Fallback decompiler（簡易版）」と出る | すべての関数 | WASM の結果に `semantic:false` が付くのを「予備」と読んでいた | WASM の結果は「C++ engine」と出す |
| 6 | 関数一覧で C++ の名前がマングルされたまま（`_Z20test_cpp_oo_featuresv`） | C++ のバイナリ | 一覧の行が生の名前を出していた | 短くデマングルした名前を出す |
| 7 | 疑似コードの行 ↔ 命令の対応表が「不完全」になる | すべての関数で「確かな対応表がない」。phase8 のテスト 19 件 | #9860 の高速化で、あとで書き込む表を凍結（`deepFreeze`）していた | 凍結をやめた |
| 8 | C++ の `this` の型が、開くタイミングで付いたり付かなかったりする | 名前がマングルされていない C++ メソッド | 12/01 の高速化で、索引ができる前は型の推論を飛ばしていた | 小さいバイナリ（4,000 関数以下）は索引を待つ。大きいバイナリは今までどおり |
| 9 | arm64e の普通の命令の `architectureId` が `arm64e` になる | 「ARM64 の 1 つのエンジンにまかせる」設計とずれる | #9806 | 呼び出す側が明示したときだけ書きかえる |
| 10 | ELF の動的再配置の出力の順番が変わった | phase4 のテスト | 12/01 の変更で JMPREL を先に読むようにした | 読む順番（予算の優先）はそのまま。出力の順番だけ RELA → REL → JMPREL に戻す |
| 11 | 解析の表示が出ない（テストでは毎回） | phase7 のテスト 2 件 | `_analyzeSeq` が未初期化だと `NaN` になる | 未初期化でも 1 から数える |
| 12 | CI のテストがブラウザなしで落ちる | `effects:test` の 11 ファイル。**main が 3 か月赤い主な原因** | `invariant-gates.yml` が Playwright のブラウザを入れていない | chromium と webkit を入れる手順を追加 |
| 13 | phase8 の UI テストが部品の順番で選んでいた | 10 件 | プロンプト 5 のたたむボタンで順番がずれた | テストを「種類で選ぶ」形にした（製品の Tab 順は変えない） |
| 14 | **実際のゲームで「うろ覚えの名前で探す」精度が下がった**（BattleCats 92.5%、TsumTsum 95%、目標 100%） | 11/22 から main の `Cross-binary accuracy` が赤 | (a) ログインの除外ルール `(…\|ast)token` に単語の区切りがなく、`last token`（l**ast token**）を隠していた（#9698）。(b) 11/26 に足した複数形の一致が、打った語そのものと同じ強さだった（語の順番が逆でも） | (a) 単語か camelCase の始まりだけにする。(b) 複数形だけの一致は 1 段弱い一致にする。ローカル計測：BattleCats 37/40 → **40/40**、TsumTsum 38/40 → 39/40（残りの 1 件は最後に緑だったコミットでもローカルでは外れる。正解表の環境差） |
| 15 | phase8 の 1 件（記号の解決の順番） | `semantic-suppression` テスト | #9847 が、ARC の呼び出しを畳むたびに戻り値を先に調べていた | 名前の条件を先に調べる（意味は同じ） |
| 16 | CI の C++ テスト用バイナリが別のコンパイラで作られる | phase7 の C++ テスト約 25 件（CI だけ） | Ubuntu 26.04 の runner では `clang++` が LLVM 18 ではない | CI で `CLANG`/`CLANGXX`/`LD_LLD` を 18 に固定 |
| 17 | デプロイのテストが `dist/` に依存していた | `npm test` が最初で止まり、その先が CI で一度も実行されていなかった | テストが前回のビルドの `dist/` を前提にしていた | テストが自分で設定と `dist/` を用意する |
| 18 | 別のバイナリを開いたとき、古い比較（diff）が「中止」で終わる | ワークスペース | #9804 で、開き直すと比較を中止するようにした | 開き直しや比較元の差しかえで止まったときは「STALE（古い）」を返す |
| 19 | プロジェクトを開き直したとき、前の位置が `.debug_*` に戻る | デバッグ情報つきの ELF | #1 と同じ探し方 | #1 と同じ関数を使う |
| 20 | 2 つのテストが逆の決まりを求めていた | `audit-track-4` と phase9 | 11/23 のテストが、9/07 の phase9 の決まり（明示的な `undefined` の予算はエラー）と逆 | phase9 の決まりに合わせた |
| 21 | テストが文字列や順番に依存していた | `view-sync`、`review-cross-binary-state`、`ida-style` | プロンプト 5 の変更（たたむボタン、かっこの削除）など | 種類で選ぶ、同じ意味の書き方も受け入れる |

回帰テスト（同じバグが戻ったら落ちるテスト）を足しました。

- `tests/phase4/binary/elf-unmapped-section-navigation.test.mjs`（1, 2, 3）
- `tests/phase4/binary/macho-arm64e-userland-chain-stride.test.mjs`（4）
- `tests/pinpoint-partial-query-recall.test.mjs` に 1 件追加（14。直す前のコードでは落ちることを確かめた）

## 4. まだ直していないこと（エンジン）

| 優先 | 問題 | 場所 | なぜ今回は直さないか |
|---|---|---|---|
| 高 | WASM がトラップしたあと、エンジンを元に戻さない。C++ のスタックが少しずつ減る | `js/core/hex-engine-bridge.js` の `catch`、`hex-engine-wasm.js` の `cachedExports` | C++ にスタックを戻す関数を足して WASM を作り直す必要がある。プロンプト 1〜4 の並行作業も WASM を作り直しているので、ぶつかる |
| 中 | `ldr w, [x, w, uxtw]` と `sxtw` で同じ引数を使うと、後のほうの符号が勝つ | `cpp/src/decompiler/passes/arm64_memory_emit.cpp:859` | 同上（WASM の作り直し） |
| 中 | rodata の範囲チェックが 64 ビットで桁あふれする | `cpp/src/decompiler/passes/arm64_general_emit.cpp:12189` | 同上 |
| 低 | `UREM → SREM`、`ASR → SHR`、`SEXT32 → ZEXT` の対応がまちがい（今は通らない道） | `cpp/src/engine_runtime.cpp:197` | 同上。今は害がない |
| 中 | x86-64 のまとめて読む処理が、読めない命令で止まっても「成功」を返す | `hex-engine-bridge.js:529` | ARM64 が先。x86-64 は Experimental |
| 中 | Mach-O の大きさ 0 のセクションで、残りのセクションが落ちる可能性 | `js/binary/macho-core.js:791` | 本物のバイナリで再現できていない |
| 中 | 実ゲーム TsumTsum の `touch timestamp` で、語が続いていない名前（`_lastTouchStartTimestamp`, double）が、続いている名前（`_lastTouchTimestamp`, NSDate *）に勝つ（pinpoint-partial 39/40） | `js/pinpoint-legacy.js` | 外れのほうだけ getter/setter を実際に確かめた証拠が付く（深く確かめるのは上位 4 件だけ）。名前の証拠の強さを 45 → 20 にしても直らなかったので、戻した。確かめる対象の選び方を変える必要がある |

## 5. まだ直していないこと（使い勝手）

| 問題 | おすすめ |
|---|---|
| 関数一覧から開くと、初めは「Overview」が出る。IDA を使う人は疑似コードを期待する | 初めのタブを Pseudo-C にする。または最後に使ったタブを覚える（今は覚える仕組みがあるが、初めは Overview） |
| 開いた直後に、トースト、警告バナー、自動解析カードが重なって、一覧の下が見えない | #2 と #3 で警告はほぼ出なくなった。カードの位置は別に見る |
| Explorer の検索で、デマングルした名前（`Base::foo`）では探せない | 検索の対象にデマングルした名前を足す |
| 疑似コードの行 ↔ 命令の「確かな」対応表は、JS の Semantic IR からしか作れない。WASM の結果では「記録された命令の位置」だけ | WASM の出力にも行ごとの対応表を付ける（大きい作業） |

## 6. CI について

- main の `Invariant Gates` は **2026-09-05 (`1205386`) から緑がありません**。
- 一番大きい原因は、ブラウザを使うテストのためのブラウザが CI に入っていないことでした（#12）。
- そのほかの失敗は、#4〜#11 と #13 です。
- 負荷が高いときだけ落ちるテストがあります（`core:test`、`tests/scpa/trial-continuation.test.mjs`）。単体では通ります。
- どのゲートからも実行されていない、失敗しているテストがあります（孤立したテスト）：`tests/swift-abi-ir.test.mjs`、`tests/fe-sweep-r4-track-02.test.mjs`。
- `npm test` は `&&` でつながっているので、最初の失敗で止まります。そのため、CI では #17 より後のテストが**長いあいだ一度も実行されていませんでした**。#18〜#21 はそこに隠れていた失敗です。
- `Cross-binary accuracy` を手で実行すると、最後に `npm test` も実行します。その中の userscript のビルドのテストが、ブラウザや生成物がない環境で落ちます（main への push では実行されない道です）。

## 7. 計測（ブランチ `ccr-f02e61e1-j57lbp`）

### Invariant Gates（`npm run check` を 4 つの lane に分けたもの）

| lane | main `a12b433`（Run 46785742877） | このブランチ `831764b`（Run 46803176018） |
|---|---|---|
| check-repo-regression（effects / phase6 / phase7 / npm test ほか） | failure | **success** |
| check-analysis-proof（invariants / semantic-v2 / baseline） | failure | **success** |
| check-phase8 | failure | **success** |
| check-phase45 | failure | **success**（1 回目は runner の `apt-get` が遅く時間切れ。失敗したジョブだけ流し直して success） |
| 全体（invariant-gates） | failure | **success**（2026-09-05 以来はじめて） |

### Cross-binary accuracy（実際のゲーム）

| | main `a12b433`（Run 46785742258） | このブランチ `bb69f66`（Run 46804347377） |
|---|---|---|
| BattleCats pinpoint / partial | 100% / **92.5%** | 100% / **100%** |
| TsumTsum pinpoint / partial | 100% / **95.0%** | 100% / **97.5%** |
| そのほかの項目（sections, funcs, disasm, xrefs, pseudoc など） | PASS | PASS |

### ローカル

- `npm test`：PASS（238 秒。LLVM 18、Playwright の chromium/webkit）
- `npm run invariants:test`：PASS
- `npm run effects:test`、`phase4:test`、`phase6:test`：PASS
- 新しい回帰テストは、直す前のコードで落ち、直したあとで通ることを確かめた

## 8. 次にすること（おすすめの順）

1. このブランチを main に入れる。main の CI が緑に戻るので、これから壊れたらすぐ気づける。
2. 第 4 章の「WASM のトラップのあとに戻す」を、プロンプト 1〜4 の WASM の作業と同じ担当で入れる。
3. TsumTsum の `touch timestamp`（確かめる対象の選び方）を直す。
4. 第 5 章の使い勝手（初めのタブ、デマングルした名前での検索）。
5. 孤立したテスト（どのゲートからも実行されないテスト）を、ゲートに入れるか消す。
