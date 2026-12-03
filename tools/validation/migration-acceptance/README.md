# 段階移行の独立受け入れ検証

WO 担当の変更と別に実行する検証です。Node の test runner、既存のブラウザ・ビルド・MCP 経路を使用します。検証は手動実行で、CI、テスト登録、プロダクトの状態を変えません。固定した候補ツリーに検証ディレクトリだけを置き、候補のコミットとテストのコミットを別々に記録します。

## 実行

Node 22.12 以上を使います。ブラウザ検証は `npm ci --ignore-scripts` と Playwright の Chromium が必要です。既存の Chromium を使う場合は `HEX_ACCEPTANCE_CHROMIUM` に実行ファイルを設定します。追加の ARM64 Mach-O はテスト実行時に Clang と LLD で生成します。`HEX_ACCEPTANCE_CLANG` で Clang を指定できます。ISA の出力評価はホストの C11 コンパイラを使い、`CC` で切り替えられます。

候補を評価する場合は、候補の SHA を detached worktree で開き、独立検証ブランチのコミットから検証ディレクトリをコピーします。候補と検証の SHA、実行コマンド、使用ツールのバージョンを結果に記録します。

```bash
suite=tools/validation/migration-acceptance
git worktree add --detach "$candidate_tree" "$candidate_sha"
git archive "$acceptance_sha" "$suite" | tar -x -C "$candidate_tree"
cd "$candidate_tree"
```

```bash
suite=tools/validation/migration-acceptance
node --experimental-vm-modules --test "$suite"/{session,evidence-graph,cycles}.test.mjs
node --test "$suite"/surfaces.test.mjs
node --test "$suite"/isa.test.mjs
node --test "$suite"/wasm-source-and-emitter.test.mjs
node --test "$suite"/protected-engine-worker.test.mjs
```

WASM のソース照合には、対象のリリースで使用を宣言した Clang、LLD、Binaryen を PATH に用意します。検証は候補の `HEAD` から収集したソースを二つの一時ディレクトリに展開します。成果物は候補ツリーに書き戻しません。別のチェックアウトを指定する場合、WASM／保護 Worker テストは `HEX_ACCEPTANCE_ROOT` を受け付けます。

保護 Worker のブラウザ検証は、Engine Worker を含む候補を使います。候補ツリーを分離した環境で `npm ci --ignore-scripts` と `npm run userscript:build` を済ませてから実行します。資産登録・バンドルの検査はブラウザ起動の前に行います。ブラウザ、Worker、必要なコンパイラが欠けた結果は受け入れ未確認として扱います。

## 変更ごとの合格条件

| 検証 | 担当 | 合格条件 |
|---|---|---|
| `session.test.mjs` | WO‑4、WO‑5 | ファイル・slice・解析世代が変わった後、旧 caller にグラフも進捗も返さず、現状態にも保存にも混入しない。新 slice の結果は読める。一つの待機者の中断で別の待機者の解析を止めず、失敗時は部分結果を明示し、同じ世代で再試行できる。 |
| `evidence-graph.test.mjs` | WO‑3、WO‑5 | 単一領域と複数領域の合成で tail と解決済み間接辺のサイト・種別・証拠が残る。同じ間接辺を両方向から読んで内容・完全性が一致する。領域欠損と、明示した種別列の欠損が完全として返らない。実 WASM に渡る集計入力に解決済み間接辺を含め、address-taken 候補を除く。 |
| `surfaces.test.mjs` | WO‑4、WO‑1 | 同じ Mach-O・同じ関数の UI raw 表示、Script の `hex.decompile`、ローカル MCP raw が同じ C トークンを返す。Query と MCP の完全性が一致する。FP、間接呼び出し、PHI、ポインタ、未対応の命令、複雑な制御フローを含む入力を通し、未対応の意味は利用面から判別できる。 |
| `isa.test.mjs` | WO‑1、WO‑2 | 供給した命令バイトと矛盾する MachineEffects を exact として発行しない。2経路の CMP が定義した Z を合流先で使用する。実 WASM が生成した C をコンパイルして実行し、分岐の各経路と FCMP の順序外比較が ARM64 と同じ結果になる。 |
| `wasm-source-and-emitter.test.mjs` | WO‑2、WO‑1、WO‑5 | 配布 WASM と埋め込みが同じバイトを持ち、独立した二回のビルドでも候補コミットの成果物と一致する。実 WASM が IR v2 の emitter ID を返し、同一入力で bridge が C を保持する。明示した戻り型が ID 1 の経路でも保たれる。 |
| `protected-engine-worker.test.mjs` | WO‑4、WO‑2 | 保護資産へ Worker が含まれ、ブラウザ向けのバンドルが成立する。opaque iframe 内で埋め込み Worker と WASM を起動し、送信済みの要求を中断できる。旧世代が終わり、再起動後に後続 RPC と WASM デコンパイルが成功する。 |
| `cycles.test.mjs` | WO‑1、WO‑4、WO‑5 | Node の ESM パーサーで静的 import・再 export を読み、6群の退役を群ごとに確認する。移行中も新しい群や既存群への新規メンバー加入を検出する。全群退役後は循環が1辺でも戻れば赤になる。 |

循環は ESM の静的依存を対象にしています。動的 import や classic Worker を含む配布到達性は、ブラウザ検証と生成物側の別の契約です。対象群だけを評価する場合は `--test-name-pattern 'cycle retirement scheduler|new or expanded'` のように指定します。

## 再利用した検証と進行中 PR

| 既存検証・担当 PR | 再利用する範囲と、今回の追加範囲 |
|---|---|
| [#4487 の世代検証](https://github.com/rhgrive3/hex-ida/blob/c0c2d426/tests/phase7/issue-4487-shared-app-artifacts-symbol-generation.test.mjs)、[#5816 の待機者検証](https://github.com/rhgrive3/hex-ida/blob/c0c2d426/tests/phase7/issue-5816-zero-waiter-producer-race.test.mjs)、[#4507 の Worker 取消](https://github.com/rhgrive3/hex-ida/blob/c0c2d426/tests/phase4/issue-4507-platform-worker-queued-cancel.test.mjs) | シンボル更新、最後の待機者が中断した後の再試行、既存 Worker のキュー取消を再利用。追加は App 側の非同期補完後の発行、slice 交代、リージョン scan の途中でファイルを交代した後の進捗、他の待機者を残す中断、一時的 scan 失敗後の再試行。 |
| [既存の scan merge テスト](https://github.com/rhgrive3/hex-ida/blob/c0c2d426/tests/issue-2059-program-merge.mjs)、[WO‑3 #9951](https://github.com/rhgrive3/hex-ida/pull/9951) | リージョン欠損・取消・容量上限、ゼロ件制限、未知関数、vtable 候補・ObjC 予算のテストを再利用。追加は種別と証拠を持つ入力を合成から照会まで通すケース、種別列の欠損、同じ辺の両方向比較。 |
| [MCP テスト](https://github.com/rhgrive3/hex-ida/blob/c0c2d426/tests/hex-ida-mcp.test.mjs) と [UI レイアウト検証](https://github.com/rhgrive3/hex-ida/blob/c0c2d426/tests/ui/pseudocode-layout.browser.mjs) | API 単体と UI 操作を再利用。追加は同じ fixture の3つの利用面を直接突き合わせる比較。 |
| [既存 E17 テスト](https://github.com/rhgrive3/hex-ida/blob/c0c2d426/tests/validation/wo1-e17-and-shadow-v2.test.mjs)、[#9942](https://github.com/rhgrive3/hex-ida/pull/9942)、[#9945](https://github.com/rhgrive3/hex-ida/pull/9945)、[#9947](https://github.com/rhgrive3/hex-ida/pull/9947)、[#9948](https://github.com/rhgrive3/hex-ida/pull/9948)、[#9950](https://github.com/rhgrive3/hex-ida/pull/9950)、[#9952](https://github.com/rhgrive3/hex-ida/pull/9952) | 既存 E17 の注入 ID、C lowering、arena、コーパス・品質ゲートを再利用。追加は配布物の実 export、型付き出力と再生成時のバイト照合。Golden は既存コマンドを実行した。 |
| [WO‑4 #9936](https://github.com/rhgrive3/hex-ida/pull/9936) | Node Worker の RPC／1,000回中断／再起動／再読込を再利用。追加は出荷用 asset とブラウザ向け bundle、および opaque iframe 内での同じ実行境界。 |
| [WO‑5 #9932](https://github.com/rhgrive3/hex-ida/pull/9932) と [#9944](https://github.com/rhgrive3/hex-ida/pull/9944) | RangeReader・大容量 ObjC 検証と既存の platform 範囲テストを再利用。UI/typecheck 修正や別の大容量コーパスは追加しない。 |
| [既存の ESM 追跡](https://github.com/rhgrive3/hex-ida/blob/c0c2d426/tests/issue-458-ghidra-trigger.mjs) | Node の同じパーサーを使用。既存テストは CI のパス網羅を検証しており、循環の拒否は別の条件。 |

## 実行記録

対象 main は `64aa023df436f1b17f23596ce0d7fa9d9badede9`。#9947 のマージ後に独立検証を再実行しました。直前の main `c0c2d426` を測った行には SHA を併記しています。候補 PR はそれぞれの head を固定した独立チェックアウトで検証しました。

| 対象 | 結果 |
|---|---|
| main の Session | 3件合格、4件失敗。旧結果の再発行3件と、ファイル交代後に旧 scan の進捗通知が残るケースを検出。別の待機者を残す取消と再試行は合格。 |
| main の証拠グラフ | 1件合格、5件失敗。tail の direct 化、合成で消える間接辺、種別列が欠けても complete として発行する挙動、双方向差、WASM 投影からの解決済み間接辺の欠落を確認。 |
| main の循環 | 6群が退役未達。パーサーの対照と新規・拡大群なしの検査は合格。 |
| main の利用面比較 | Chromium 156 で関数単位では8件合格、1件失敗。LDAXP は3面で同じ C を返すが、異なる2要素をロードする箇所を同じアドレスから2回ロードする C に置き換え、Query と MCP が `complete` として返す。 |
| main と #9947 `25b7b6b` の実 WASM | どちらも配布バイナリと埋め込みが一致。実 emitter は tier 13／ID 0 で、IR v2 の emitter 契約と型付きの出力を保持する契約は未達。既存 Golden は更新前の main `c0c2d426` で45関数すべてに差分（計106件）。 |
| ソース照合 | Debian Clang／LLD 14.0.6、Binaryen 108 で #9947 を二回クリーンビルドし、同一 Git ツリーの main `64aa023` の配布 WASM `d9d3583a…80c5` と埋め込み JS `41d0aa0f…5bd3` に両回一致。Clang／LLD 19.1.7、Binaryen 120 の二回は互いに一致したが、配布ペアとは異なる。Actions のログで確認できた工程とツールの正確なバージョンは引き継ぎに記録。 |
| #9951 `80f2979` と #9953 `905a564` | 各 PR の既存検証はそれぞれ2件、8件合格。どちらも独立グラフ検証は1件合格、5件失敗。#9953 の proven/candidate 昇格条件と独立グラフ検証は異なる条件。 |
| #9936 `cb9b34c` | 既存 Node Worker RPC 7件合格。独立検証は2件失敗。ブラウザバンドルで `node:worker_threads` を解決できず、保護資産リストにも Engine Worker がない。opaque iframe 内の新 Worker の RPC と中断は前提段階で止まり、実行未確認。main は Engine Worker 自体が未収録。 |
| #9932 `33a2284` | 独立 Session 6件合格、1件失敗。解析中にファイルを切り替えるとファイル A の結果は破棄され、ファイル B のグラフも維持されるが、A の進捗が切り替え後に1件届く（期待0件）。`shared-app-artifacts.js` の `publishProgress` は発行時に世代を確認しない。別の待機者を残す取消と一時的な失敗後の再試行は合格。 |
| ISA | main、#9945 `d70bb0e`、#9950 `0c54527` の配布物で1件合格、3件失敗。JS SSA の Z 合流は合格。命令バイトと矛盾する exact、WASM の NZCV 合流の拒否、FCMP の NaN 時の分岐結果の反転を再現。 |
| #9954 `a31b7ec` | 64 KiB 境界を越える ObjC 構造体・文字列と真の EOF を検証する担当テスト1件が合格。新規追加なし。 |
| 基盤の対照 | main で既存の関連テスト9件が合格。既存 registry 検証も4900件登録・未登録0件で合格。 |

証拠グラフの5件は、最小再現、実測値、修正箇所を含む [#9951・#9953 向け引き継ぎ](./graph-handoff.md) を参照してください。ビルドの出所とブラウザ実行前提は [WASM と保護 Worker の引き継ぎ](./wasm-worker-handoff.md)、ISA の命令列と結果は [ISA の引き継ぎ](./isa-handoff.md) に記録しています。

候補比較はローカルの固定 SHA で実行しました。実機 iPad、リリース用コーパス、配布済み環境の build ID、必須 CI による exact-SHA 判定は対象外です。
