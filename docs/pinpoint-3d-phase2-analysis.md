# Pinpoint Phase 2　3D アプリで数量の更新を見逃す理由

基準は `4c39d286acbf7215e2cbcaf3b59475fd22238f2a`（`claude/pinpoint-3d`）、エンジンは `d77783d8d935`。**bainary-test の手動は6問すべて1位**。training3d の手動は21問中8問が上位40に入り、残る13問のうち7問では添字や複数段の参照を追えないことが主因だった。training2 の指定9問は上位40に1問、上位100に2問。両調査の正解35関数の入口はすべて一致し、最大1,826命令だった。

## 標準測定の全体像

|対象|質問数|手動 上位1 / 3 / 10 / 40|手動 MRR|自動 上位1 / 3 / 10 / 40|自動 MRR|
|---|---:|---|---:|---|---:|
|bainary-test|6|6 / 6 / 6 / 6|1.0000|4 / 4 / 4 / 4|0.6667|
|training2 指定|9|0 / 0 / 1 / 1|0.0139|0 / 1 / 2 / 2|0.0593|
|training2 同じ5アプリの全問|15|2 / 2 / 4 / 6|0.1660|3 / 4 / 5 / 5|0.2356|
|training3d 全13アプリ|21|1 / 3 / 5 / 8|0.1119|1 / 4 / 6 / 6|0.1362|
|holdout3d 非公開集計、10アプリ|17|5 / 7 / 9 / 10|0.3558|3 / 5 / 7 / 7|0.2492|

手動の標準上限は40件。MRR は各質問の最良順位の逆数を全質問で平均し、圏外を0とする。指定9問は15問の部分集合。training3d は13/13、非公開集計は10/10で測定成功。非公開側は提供された集計値と `holdout3dSha256` のみを転記した。ハッシュは `0664002379f86109242ed1c7ebe83bdf2e2142626c3d9572eaf9003ed989a469`。個別の調査や改善案の選定には使っていない。

レビュー後の3D コーパスは23アプリ、38問、61対象関数。training3d は13アプリ、21問、32対象関数。非公開側のアプリ比率は 10 / 23（43.48%）。ScummVM は分割をまたいで共通のフレームワークを使うため、アプリの分離は共有実装の完全な独立性を保証しない。

レビュー前の training3d は14アプリ、22問で、手動上位40は 8 / 22（MRR 0.1068）、自動は 6 / 22（0.1301）。除外1問とラベル訂正1問を反映して再測定した。エンジンは同じで、MRR の差には分母の変更が含まれる。

順位は1始まり。— は JSON の null（返された一覧に該当関数なし）。手動は質問ごとの最良順位。自動は関数ごとに各目的の候補を順に調べる。通常は小さい順位を残すが、質問と目的が一致すると（`g.goal.id === row.goal`）、先に見つけた別目的の良い順位をより低い順位でも上書きできる（`scripts/eval-pinpoint-ground-truth.mjs:80–82`）。その後の目的で再び良い順位が見つかれば更新する。最後に質問内の関数間で最良順位を採る。括弧内は採用された目的で、手動の質問と別の目的も含む。構造候補一覧や最終ピン判定とは区別する（`scripts/eval-pinpoint-ground-truth.mjs:55–85`、`scripts/eval-pinpoint-corpus.mjs:75–80,98–105`）。

### bainary-test

|質問|解決した開始位置|手動 / 総候補|自動|手動の理由|
|---|---|---|---|---|
|コイン|`0x1001a5384`|1 / 559|1 (money)|state-key:56, class-owner:18|
|メダル|`0x1004a2808`|1 / 399|1 (medal)|state-key:37, class-owner:18|
|プレイヤーランクEXP|`0x1009ccb1c`|1 / 772|1 (level)|state-key:56|
|スコア|`0x1009cbec4`|1 / 1343|1 (score)|state-key:56|
|即終了|`0x1009b83a4`|1 / 197|—|countdown:48|
|時間停止|`0x1009b83a4`|1 / 570|—|countdown:48|

手動 MRR 1.0000。即終了と時間停止は同じ命令位置を使う別質問で、分母は6を維持。6件の pin.verdict はすべて ambiguous。

## 分類方法

各質問に主因を1件、裏付けのある副因を0件以上付けた。A は書き込みの委譲、B は添字・多段参照・コンテナ、C はネイティブに更新本体がないスクリプトやバイトコード、D は浮動小数点またはベクトル演算での由来の喪失、E はサイズ上限やインライン化、F は文字と値の断絶（入力語彙を含む）、G は境界誤りや上記以外の制限。複数の検索経路があるので、正解の更新を直接阻む要因を主因とし、他の経路での不足は副因とした。training2 では既にヒットした質問の弱い経路も調べた。training3d では標準の手動40位以内に入らなかった質問に限った。

## training2 の指定9問と同じ5アプリの測定

### 指定9問の診断

|アプリ|質問|手動200|自動|主因|副因|初めに失われる情報、または残る制限|
|---|---|---:|---|---|---|---|
|bzflag|スコア|—|—|B|A・F・G|部分オブジェクトと添字から渡す保存先がつながらず、単純代入も64件外|
|pioneer|HP|—|5 (damage)|F|A・G|船体を示す語と HP が結び付かず、減算形状も64件外|
|pioneer|燃料|8|—|D|A|乗算側の引数が失われるが、保存時ラベルと同じ項目が一致|
|redeclipse|HP|—|—|G|F|間接呼び出しで退避したポインタと引数の由来を消去|
|redeclipse|弾薬|—|—|B|F|拡張・シフト付き添字で基底を喪失|
|openmw|所持金|92|—|F|A・B|単純代入に直接ラベルなし。取引は間接キー付き呼び出し|
|openmw|スタミナ|—|3 (attack)|A|B・F|一時コピーの変更から末尾呼び出し、添字付き一括保存へ|
|openarena|弾薬|—|—|B|A・F|添字のシフトと加算が別命令。取得側は PLT 越しに委譲|
|openarena|アーマー|—|—|F|—|日本語入力で数量判定に入らず、形状12位を利用できない|

**手動の内訳**

* 1–40位　pioneer 燃料
* 41–100位　openmw 所持金
* 101–200位　なし
* 一覧外　bzflag スコア、pioneer HP、redeclipse HP、redeclipse 弾薬、openmw スタミナ、openarena 弾薬、openarena アーマー

過去の失敗リストに対する現在の位置を示す。旧ビルドの対照実験はしていないため、前後差の因果は主張しない。質問にヒットした行の加点理由と、形状だけで何位だったかを分離している。

|分類|A 委譲|B 添字・多段|C スクリプト|D 浮動小数点|E サイズ等|F 文字の接続|G その他|
|---|---:|---:|---:|---:|---:|---:|---:|
|主因|1|3|0|1|0|3|1|
|副因|5|2|0|0|0|5|2|

主因は質問につき1件。副因は重複可。既に検索できる場合も弱い経路を分類した。G はスタック合流または上位64件の選抜で、開始位置の誤認は0件。

### 5アプリの全15問

`baseline-phase2-9.json` は指定名のまま、公式評価器が選択した5アプリ全15問を収録。追加6問も分母に含めた。

|アプリ|ID|質問|標準40|詳細200|自動|対象9問|
|---|---|---|---:|---:|---|---|
|bzflag|q0|スコア|—|—|—|○|
|openarena|q0|スコア|1|1|1 (score)||
|openarena|q1|弾薬|—|—|—|○|
|openarena|q2|HP|16|16|1 (damage)||
|openarena|q3|アーマー|—|—|—|○|
|openmw|q0|所持金|—|92|—|○|
|openmw|q1|HP|—|46|—||
|openmw|q2|スタミナ|—|—|3 (attack)|○|
|openmw|q3|レベル|1|1|1 (level)||
|openmw|q4|評判|19|19|—||
|pioneer|q0|HP|—|—|5 (damage)|○|
|pioneer|q1|燃料|8|8|—|○|
|redeclipse|q0|スコア|4|4|—||
|redeclipse|q1|HP|—|—|—|○|
|redeclipse|q2|弾薬|—|—|—|○|

|分母|手動の上位1 / 3 / 10 / 40 / 100 / 200|自動の上位1 / 3 / 10 / 40 / 100 / 200|
|---|---|---|
|詳細 9問|0 / 0 / 1 / 1 / 2 / 2  (MRR 0.0151)|0 / 1 / 2 / 2 / 2 / 2  (MRR 0.0593)|
|詳細 15問|2 / 2 / 4 / 6 / 8 / 8  (MRR 0.1682)|3 / 4 / 5 / 5 / 5 / 5  (MRR 0.2356)|

標準40件の公式 MRR は手動 0.1660、自動 0.2356。一覧外は逆順位0で計算。

全36行について標準と詳細で関数開始位置、40位以内の順位、自動順位・目的が一致した。

### 対象20関数の照合

ELF はデバッグシンボルの st_size、Mach-O は LC_FUNCTION_STARTS の次の開始までを4で割り、範囲指定した `llvm-objdump-18 -d` の出力行数と照合した。「走査」は J:80–81 と `js/analysis/state-key-wasm.js:49–78` による次の開始までの語数。ELF では末尾のアラインメントを含む場合がある。

|アプリ・質問|関数|シンボル|row.function|命令数 / 走査|手動 / 全体|自動|手動の理由|
|---|---|---|---|---:|---|---|---|
|bzflag スコア|`Score::changeScoreElement`|`0x10005999c`|`0x10005999c` ✓|30 / 30|— / 102|—|—|
|bzflag スコア|`bz_resetPlayerScore`|`0x100016420`|`0x100016420` ✓|73 / 73|— / 102|—|—|
|bzflag スコア|`bz_resetTeamScore`|`0x10001d4d8`|`0x10001d4d8` ✓|102 / 102|— / 102|—|—|
|bzflag スコア|`bz_resetTeamScores`|`0x10001fdd4`|`0x10001fdd4` ✓|1 / 1|— / 102|—|—|
|bzflag スコア|`resetPlayerScores`|`0x1000797e8`|`0x1000797e8` ✓|42 / 42|— / 102|—|—|
|bzflag スコア|`resetTeamScores`|`0x1000796e0`|`0x1000796e0` ✓|66 / 66|— / 102|—|—|
|pioneer HP|`Ship::DoDamage`|`0x1000c7800`|`0x1000c7800` ✓|159 / 159|— / 168|—|—|
|pioneer HP|`Player::DoDamage`|`0x1000a6670`|`0x1000a6670` ✓|67 / 67|— / 168|5 (damage)|—|
|pioneer HP|`Ship::SetPercentHull`|`0x1000c6c70`|`0x1000c6c70` ✓|46 / 46|— / 168|—|—|
|pioneer 燃料|`Ship::UpdateFuel`|`0x1000c8e00`|`0x1000c8e00` ✓|48 / 48|— / 135|—|—|
|pioneer 燃料|`Propulsion::UpdateFuel`|`0x100184cd4`|`0x100184cd4` ✓|45 / 45|8 / 135|—|field-label:37|
|redeclipse HP|`server::dodamage`|`0x10028464c`|`0x10028464c` ✓|1826 / 1826|— / 72|—|—|
|redeclipse 弾薬|`server::takeammo`|`0x100264400`|`0x100264400` ✓|6 / 6|— / 66|—|—|
|openmw 所持金|`MWMechanics::CreatureStats::setGoldPool`|`0x81ca30`|`0x81ca30` ✓|2 / 4|92 / 339|—|value-form:9, called-by-match:8, store:8, popular:2|
|openmw 所持金|`MWGui::TradeWindow::addOrRemoveGold`|`0x5911e0`|`0x5911e0` ✓|70 / 72|151 / 339|—|called-by-match:8, store:8, compare:6|
|openmw スタミナ|`MWMechanics::CreatureStats::setFatigue`|`0x81bf50`|`0x81bf50` ✓|3 / 4|— / 95|—|—|
|openmw スタミナ|`MWMechanics::applyFatigueLoss`|`0x85a420`|`0x85a420` ✓|193 / 193|— / 95|3 (attack)|—|
|openarena 弾薬|`Add_Ammo`|`0x76660`|`0x76660` ✓|14 / 16|— / 65|—|—|
|openarena 弾薬|`Pickup_Ammo`|`0x766a0`|`0x766a0` ✓|12 / 12|— / 65|—|—|
|openarena アーマー|`Pickup_Armor`|`0x76860`|`0x76860` ✓|26 / 28|— / 0|—|—|

## 共通の判定経路と training2 の命令別根拠

### 手動と自動の経路

行番号はこの調査の基準コミットに固定した。以下では `M` を `cpp/src/analysis/member_scan.cpp`、`R` を同じディレクトリの `member_rank.cpp`、`J` を `js/analysis/member-label-wasm.js` とする。

* **質問の入口**　`js/analysis/quantity-words.js:10–33,36–47,55–57` が質問から数量 ID を選ぶ。`js/analysis/investigation-service.js:1373–1383,1396–1414` は数量 ID か数値保存のプリセットがあるときに手動検索に形状を渡す。数量 ID があるときだけラベルも照合する。`js/rank.js:1661,1669–1672,1703–1710,1807–1837` が保存キーと項目ラベルの強い方を採用し、同一関数の文字列分を控除して形状を別に加点する。一般の演算・保存点は既存候補が対象。
* **項目の同一性**　M:193–225,367–417,590–639 は親ノードと定数変位からロードを記録し、同じ場所に戻る値を判定する。固定変位の多段ロードは可能。レジスタ添字付きメモリは M:595 で除外される。別命令でアドレスを作っても M:557–571,720–726 が加算として扱い、M:413 が `AddConst` 以外の変化を持つアドレスを拒否する。リテラル保存は形状の統計には入り得るが M:392 でラベル用の書き込みから外れる。`state_key_scan.cpp:309–323,489,674–682,695–700` の別経路も、既知の共有領域またはそこからのポインタと保存キーの対応を要する。任意の引数オブジェクトの代替経路にはならない。
* **文字列の接続**　J:151–156,193–214,285–319,324–358 が参照された文字列等を集め、R:98–130 が英語を単語・大文字境界で照合する。M:889–918 は前方14件、後方10件の対象アクセスと最大4呼び出しに制限し、別の未一致文字で止まる。M:921–949 は同一呼び出しの引数も調べる。R:226–249,330–380 は位置、幅、ベクトル区分、根の一致や希少性、競合を評価する。文字の存在だけでは得点にならない。
* **値の形状**　M:795–838 が関数内の項目ごとに18特徴を求め、`member_shape_table.hpp:2–20` の重みの和が正の最良1件だけを出す。J:17,169–177,217–237、R:200–201,389–413 が得点順、同点は関数順で **64件** に絞る。同点は点数を共有しても、64件の枠は拡大しない。手動の `--limit 200` はこの前段の枠を変更しない。以下の「形状順位」はブラウザの同じインデックスに対して WASM の走査結果をこの順で並べた位置で、質問の順位とは別。
* **自動表示**　`investigation-service.js:1609–1618,1630–1640`、`js/auto.js:494–506` では数量対応プリセットごとに上限12件を評価する。`js/analysis/auto-rank-run.js:349–380` と `auto_rank_score.cpp:301–323` は既に有効な候補だけを形状で補強する。`auto_function.cpp:237–255` は後段で順位・形状・RTTI の行を統合する。独立の構造候補（`investigation-service.js:26,110–120,1675` の形状先頭8件）は自動順位の測定外。`js/evidence.js:377–381` はラベルと形状を推論として区別し、`js/narrate.js:958–964,1007–1008,2150–2151` は形状だけでは何の値か不明と表示する。この境界を保つ。

### 1. bzflag スコア

**B、次いで A・F・G。** 6関数の文字列参照はすべて空。9種のスコア関連ラベルは他所にある。`score`（0x1000f708d）はオプション解析 0x1000333b8、`Team scores reset.`（0x1000faf8c）はコマンド 0x10006aab4 が参照する。0x10007a034 のリセット通知に結び付いた +0 の読みは8バイトで、下記の4バイト書き込みと R:246–249 で一致しない。

* `Score::changeScoreElement` は 0x1000599b8 の `ldr w21,[x2]` に続き 0x1000599bc で `str w3,[x2]`。値を置換し、旧値と新値をイベントへ渡す。実際に呼び出す `Score::reset` は 0x100059a9c / 0x100059aac / 0x100059ac0 で x2 に部分オブジェクト +4 / +8 / +12 を作る。M:217–228 は変位付き引数を運ばず、R:293–310 は大域ルートしか伝えない。関数内では x2+0 の `FromArg`（16）、形状 0.89 の88位で落ちる。変更量を加える命令はない。
* `bz_resetPlayerScore` は 0x100016454 の `ldr x21,[x8,w0,uxtw #3]` で基底を失う（M:595,619,647–653）。0x100016470 / 0x1000164bc / 0x1000164f0 の3個のゼロ保存は +0x374 / +0x378 / +0x37c。添字を追えても M:392 のリテラル制限が残る。
* `bz_resetTeamScore` は変換結果を 0x10001d510 の `add x22,x8,w0,uxtw #4` に使う。M:561–569 は定数基底と関数戻り値を固定フィールドに復元できない。0x10001d518 / 0x10001d568 の `strh wzr` は +2 / +4 のゼロとして統計にだけ残り、各 −0.91。別経路の 0x10001d5e4 / 0x10001d620 もゼロ、0x10001d644 は16バイト刻み。
* `bz_resetTeamScores` は 0x10001fdd4 の `b 0x1000796e0` だけ。M:757–769 は末尾呼び出しを記録するが、書き込み効果を呼び出し元に戻さない。
* `resetPlayerScores` は 0x100079830 の添字ロード、0x100079840 の `add x0,x25,#0x370`、0x100079844 の `bl 0x100059a8c` と進む。0x100079848 が書くのは送信用ポインタ配列。実際の変更は上記の2段先。
* `resetTeamScores` は 0x100079740 / 0x100079780 で半語を読み、0x1000797a8 の `stur wzr,[x21,#-2]` でまとめて消し、0x1000797ac で x21 を16進める。0x100079734 のループ入口で複数回定義された x21 が残らない（M:292–308,330–333）。単一の増減形状はない。

### 2. pioneer HP

**F、次いで A・G。** 0x1003105ed の `hit_points` は 0x100034f4c と 0x100035224 の別クラスの保存・読み出し。船の更新が実際に渡す `hullMassLeft`、`hullPercent`、`shieldMassLeft` は 0x100315de2 / 0x100315def / 0x100315dfb にある。数量辞書13行の HP 語と R:98–130 では一致しない。HP の一致18種にも +0x430 の対応はない。

* `Ship::DoDamage` は 0x1000c7830 で入力を乗算、0x1000c7844–0x1000c7858 で防護量 +0x440 を減らす。0x1000c79a8 / 0x1000c79ac / 0x1000c79b0 は `ldr s0,[x19,#0x430]`、`fsub s0,s0,s8`、同所への `str s0`。0x1000c79b8–0x1000c79c8 は該当キーと項目アドレスを同時に渡す。M:658–671 は両方の減算を認識し、実測 `how=10`（MinusArg + ByFirst）。4項目・9呼び出しのため両者とも1.72、M:829 が先の +0x440 を選び形状100位。浮動小数点の命令未対応を主因にできない。
* `Player::DoDamage` は 0x1000a6688 で上記に委譲。0x1000a6700 は割合を取得し、0x1000a6744 / 0x1000a674c は効果音の文字を選ぶ。0x1000a6764 は別項目 +0x3f8 のゼロ保存である。自動での5位は damage 目的。効果音名の Hit は `js/goals.js:69–71` と整合する。評価器は自動の加点内訳を出力しないため、寄与の確定はできない。
* `Ship::SetPercentHull` は 0x1000c6cb4–0x1000c6cc0 で別オブジェクトの上限と割合を掛け、0x1000c6cc4 で +0x430 に保存。0x1000c6ccc / 0x1000c6cd4 / 0x1000c6cdc は同じ文字とアドレスを渡す。M:630–634 の `Derived`（64）で、形状に引数由来の保存が残るが1.87の69位。64位は1.92。

### 3. pioneer 燃料

**D、次いで A。** この基準ではラベル経路が成功する。分類は形状経路の弱点を指す。

* `Ship::UpdateFuel` は 0x1000c8e14 で +0x3e0 のポインタを取り、0x1000c8e18 で 0x100184cd4 に委譲。0x1000c8e28 で +0x80 を読み、0x1000c8e38 でスタックへ、0x1000c8e40–0x1000c8e50 で `fuel`（0x100315f7d）を表示用に渡す。M:609–615 はスタック保存を項目に数えない。0x1000c8e94 / 0x1000c8eac は Lua イベント通知で、燃料を減らす本体はネイティブにある。
* `Propulsion::UpdateFuel` は 0x100184d38 の `ldr d3,[x0,#0x80]`、0x100184d44 の `fcvt d0,s0`、0x100184d4c の `fmsub d0,d0,d1,d3`、0x100184d68 の `str d0,[x0,#0x80]`。M:668–670 は加減算の元だけを残し乗算側を unknown にする。実測は `mod=2, how=0`。8バイト幅と 0x100184d80 の状態バイト保存もあり、形状は0.13の940位。対して `LoadFromJson`（0x100184424）の 0x1001844bc–0x1001844c0 が `thruster_fuel`（0x10031e315）を取り、0x1001844dc に同じ +0x80 の `str d0` がある。ブラウザの別走査でもこの読取側と更新側の結合を確認。評価行は `field-label:37`。形状による獲得ではない。別走査では +0x440 の防護量にも `fuelMassLeft` が近接由来で誤結合しており、距離を一律に緩めると逆効果になり得る。

### 4. redeclipse HP

**G（呼び出し・合流で値の由来を失う）、次いで F。** `server::dodamage` は1,826語。関数の途中での解析喪失を、基準の `Scanner::run` に読み取り専用の状態出力だけを加えた一時検証器でも追跡した。

* 0x100284680 が x0 を x19 に保存し、0x1002846c0 が引数 w2 を [sp,+0x9c] に退避。0x1002846f0 の `blr x8` で M:543–549,282–290 が全スタックスロットを無効にする。トレースではこの時点で +0x9c が引数ノード5から未記録に変わる。
* 0x1002846fc と 0x10028471c のどちらの経路も `stp x20,x19,[sp,#0xb0]` で +0xb8 にオブジェクトを置く。ループの 0x10028477c の `blr x8` が再び全スロットを無効化。M:323–343 の分岐保存はレジスタだけなので、ループを通らない経路のスタックも復元されない。0x1002847a8 / 0x1002847e4 の `ldp x24,x20,[sp,#0xb0]` で x20 は不明。0x10028495c の `ldr w9,[x20,#0x48]` が M:413 で項目にならない。
* 0x100284990 / 0x1002849b8 で w15 を再読、0x1002849bc で `sub w9,w9,w15`、0x100284a08 の `csel` を経て 0x100284a0c で +0x48 に保存。トレースでは減算前に w9 と w15 がともに不明。8個の保存先が統計に残るが更新は0件。この減算の浮動小数点処理は上限側にある。既存候補には1,500命令を超えると −6 点の補正もあり得る（`js/rank.js:20,1712`）が、この場合は書き込み情報の消失が先に起きる。0x1003a1b77 の `health` は HUD 関数 0x100232f10 が参照し、HP の15件の結び付きに +0x48 はない。本体の参照は送信用書式等である。

### 5. redeclipse 弾薬

**B、次いで F。** `server::takeammo` 全6語のうち最初の 0x100264400 が `add x8,x0,w1,sxtw #2`。M:720–726,557–571 で x8 の `mod` に Add が付き、0x100264404 の `ldr w9,[x8,#0x4c]` が M:413 で拒否される。0x100264408 の `sub w9,w9,w2`、0x10026440c の `bic w9,w9,w9,asr #31`（負値をゼロに制限）、0x100264410 の同じ位置への保存が続く。書き込み・形状とも0件。クランプより前で既に切れている。0x1003bf0be の `ammo` を参照するのは初期化関数 0x1002ec59c。0x100387891 の `pistolammoadd` は R:112,118–129 で単語が分かれない。一致した2種のラベルに対応する23件に +0x4c はない。

### 6. openmw 所持金

**F、次いで A・B。** 直接の残高保存と取引時のアイテム変更は異なる経路である。

* `CreatureStats::setGoldPool` は 0x81ca30 の `str w1,[x0,#0x2ec]` と復帰だけ。同じ項目の 0x81ca40 の getter は `ldr w0,[x0,#0x2ec]`。両方ともラベルを渡さない。M:634 の `FromArg` で、M:375–380 では単純代入。形状の得点1.87は引数、幅、変位による。ブラウザの形状では1,208件中53位、64位も同点。所持金の一致28種・結合238件のうち +0x2ec は0件。手動92位の内訳は形状9、関連関数からの呼び出し8、保存8、被呼び出し頻度2。呼び出しの加点は `js/rank.js:1629–1631`、形状は同1835–1837。指定9問の正解行で `value-form` を得たのはこの関数だけ。
* `TradeWindow::addOrRemoveGold` は 0x5911fc–0x591220 の参照列と仮想呼び出しからコンテナを得る。0x59122c–0x591240 は x1 にキー、w2 に量を置き `bl 0x6e7c60`（add）。0x59128c は `neg w2,w20`、0x5912a0–0x5912a8 は `b 0x6eb3a0`（remove）。両方の x1 は 0xd6e0f8 から読む。ELF 再配置は 0xd78288 の `ContainerStore::sGoldId` を指す。M:511–534 の直接文字・定数アドレスの経路では GOT からロードしたキーを文字にできず、R:341–353 のキー付き呼び出しにもならない。関数内で永続値の保存なし。0xb0f950 には `gold_001`、0xafd838 には `GoldLabel` がある。初期化関数の 0x41a5f4–0x41a5f8 が同じ GOT エントリを読み、0x41a604–0x41a610 でそのオブジェクトと 0xb0f950 を渡す。GoldLabel は別画面の 0x537770 が参照する。手動151位は関連関数からの呼び出し8、一般の保存8、比較6。保存点には目的の残高という保証がない。

### 7. openmw スタミナ

**A、次いで B・F。** 0xb1b408 / 0xb1b420 / 0xb1b438 の `fFatigueAttackBase` / `fFatigueAttackMult` / `fWeaponFatigueMult` を 0x85a498 / 0x85a4e0 / 0x85a52c で参照。自動3位は attack 目的で、Attack と Weapon は `js/goals.js:44–46` と整合する。これらは損失の係数で、数量辞書21行は fatigue を含まない。0xb02628 の `Stamina` は辞書に一致するがこの2関数のラベルではない。参照元は HUD の 0x58afc0 で、2件の結合に +0x84 はない。

* `applyFatigueLoss` は 0x85a580 の間接呼び出し後、0x85a588 で `getFatigue`（0x81ba90、+0x84 の参照を返す）を呼び、0x85a590–0x85a594 で16バイトをスタックにコピーする。0x85a60c は `getCurrent`、0x85a624–0x85a62c は `ldr s0,[x4]`、`fsub s0,s0,s8`、`str s0,[sp,#0x70]`。0x85a630 と 0x85a63c が `setCurrent` と `setFatigue` に渡す。M:547–549 は戻り値を新ノードとし、M:609–615 は一時スロットへ保存するだけ。減算結果と永続項目が同一関数内でつながらない。
* `CreatureStats::setFatigue` は 0x81bf50 で引数を x2 に移し、0x81bf54 で w1=2、0x81bf58 で `b 0x81bdd0`。実際の保存先は `setDynamic` の 0x81bdfc–0x81be08 にある。`add x0,x0,w1,sxtw #4` の後 +0x64、`ldp x2,x3,[x2]`、`stp x2,x3,[x0]`。添字2なら +0x84 で getter と一致。M:217–228 は定数選択子と呼び出し先の書き込みを要約しない。ネイティブコードに完結しており C の根拠はない。

### 8. openarena 弾薬

**B、次いで A・F。** `ammo_shells`（0x98540）は辞書18行で単語にできるが、再配置が 0xd2028 のデータ表を指す形で格納される。J:195–205 の参照収集から得た一致は 0x9de48 の `ammo` 一種で、別の `Cmd_Give_f`（0x6f420）にキー付き呼び出し1件。+0x178 の項目結合はない。

* `Add_Ammo` は 0x76660 の `ldr x3,[x0,#0x208]` までは追える。0x76664 の `sbfiz x1,x1,#2,#32` と 0x76668 の `add x5,x3,x1` で M:735–739,720–726 が添字を項目アドレスとして保持できない。0x7666c–0x76674 の +0x178 に対するロード、`add w2,w4,w2`、保存が M:413 で結び付かない。0x76678–0x76690 は同じ計算で再読し200に制限する。非添字の +0x208 自体に問題はない。
* `Pickup_Ammo` は 0x766ac–0x766bc で個数と種別を読み、0x766c0 の `bl 0x23610` で委譲する。元 ELF の PLT 0x23610–0x2361c と JUMP_SLOT 0xce8e8 が `Add_Ammo`（0x76660）を裏付ける。M:217–228,767、J:179–190 の引数ルート伝播には PLT 越しの書き込み要約がない。戻りの40は定数で、残弾保存ではない。

### 9. openarena アーマー

**F。** `Pickup_Armor` は 0x76860 / 0x76864 で2個のポインタをたどり、0x76868 / 0x7686c で +0xc8 と +0x40 を読む。0x76870 の `add w5,w4,w3`、0x76874 の `str w5,[x2,#0xc8]` が実際に認識され、`mod=1, how=0`（加算量もメモリ由来）、形状1.79の **12位**。0x768a8–0x768b4 は上限処理。0x958e8 に `Armor`、0x97d68 に `item_armor_shard` があり 0xd1a60 / 0xd19c8 のデータ表から参照される。0x9e870 には armor を含むログ書式もある。質問は `free`、数量 ID 空、`asksForAmount=false`。辞書10–33行に対応行がなく、`js/goals.js:55–56` の英語 defense 語だけでは日本語入力が届かない。`investigation-service.js:1377–1382` で形状が渡らず候補全体が0件。添字・多段ロードを直すだけでは変わらない。

## training3d の全21問

|アプリ|ID|質問|手動40|自動|手動上位40の最良関数|
|---|---|---|---:|---:|---|
|astromenace|q0|アーマー|—|—|—|
|astromenace|q1|スコア|—|—|—|
|bladerunner|q0|HP|10|2|`BladeRunner::ScriptBase::Actor_Set_Health`|
|bladerunner|q1|弾薬|22|—|`BladeRunner::ScriptBase::Give_McCoy_Ammo`|
|bladerunner|q2|スコア|2|2|`BladeRunner::ScriptBase::Police_Maze_Increment_Score`|
|briquolo|q0|残機|7|—|`TableauJeu::SetNombreVie`|
|descent3|q0|シールド|—|—|—|
|descent3|q1|エネルギー|—|—|—|
|descent3|q2|弾薬|—|—|—|
|descent3|q3|スコア|—|—|—|
|dhewm3-doom3|q0|HP|2|2|`idPlayer::Damage`|
|dhewm3-doom3|q1|アーマー|—|—|—|
|dhewm3-doom3|q2|弾薬|—|—|—|
|extremetuxracer|q0|スコア|29|9|`CScore::AddScore`|
|flightgear|q0|燃料|—|—|—|
|freescape|q0|シールド|—|—|—|
|gltron|q0|スコア|—|—|—|
|neverball|q0|スコア|—|—|—|
|pong2|q0|スコア|—|—|—|
|serious-sam-tfe|q0|MP|1|1|`CPlayerWeapons::AddManaToPlayer`|
|torcs|q0|ピット時間|38|4|`ReUpdtPitTime`|

上位40の8問は bladerunner の3問と briquolo、dhewm3-doom3、extremetuxracer、serious-sam-tfe、torcs の各1問。自動の6問はいずれもこの8問に含まれる。dhewm3-doom3 の HP は 0xf4cac の `idPlayer::Damage` に `field-label:26` と `string-ref:20` 等が付いた。対照的に torcs のピット時間は free、数量 ID 空、`asksForAmount=false` で、0x8e44 は正の形状を持たず、手動38 / 42位の理由は `called-by-match:8` のみ。自動4位の目的は damage。時間の意味が認識されたとは限らない。

### 手動で上位40に入らなかった13問

|番号|アプリ・ID|質問|手動200|主因|副因|最初の障害または残る制約|
|---:|---|---|---:|---|---|---|
|1|astromenace q0|アーマー|—|F|G|質問語が対象外。保存は耐性関数の戻り値2件|
|2|astromenace q1|スコア|—|B|F|ループに入ると表の基底と繰り下げ値が不明になる|
|3|descent3 q0|シールド|—|B|F|一つ目の配列から別配列の添字を引く|
|4|descent3 q1|エネルギー|—|B|D・F|536バイト刻みの要素。片方の経路に融合積和もある|
|5|descent3 q2|弾薬|—|B|F|2種類の添字と半語の上限付き加算|
|6|descent3 q3|スコア|—|B|F|添字を3倍してから8倍するアドレス計算|
|7|dhewm3-doom3 q1|アーマー|—|F|G|質問語が対象外。別の時刻保存が形状を代表|
|8|dhewm3-doom3 q2|弾薬|128|G|F|定数によるリセット。呼び出し元からの点だけが残る|
|9|flightgear q0|燃料|—|A|B・F|添字で選んだ対象に減算を委譲|
|10|freescape q0|シールド|—|B|F|ハッシュ検索の戻り値でポインタを引く|
|11|gltron q0|スコア|—|B|F・G|ループ内で要素からポインタを読みゼロ保存|
|12|neverball q0|スコア|—|A|B・F|部分オブジェクトを渡し記録の挿入を委譲|
|13|pong2 q0|スコア|—|G|—|固定位置にゼロをまとめて書く|

この13問の自動順位はすべて圏外。詳細200件を調べると41–100位が0問、101–200位が1問、残る12問は圏外だった。総候補数が200を超える場合、さらに下の順位は未測定である。

### training3d の主因と副因（13問）

|集計|A 委譲|B 添字・多段|C スクリプト|D 浮動小数点|E サイズ等|F 文字の接続|G その他|
|---|---:|---:|---:|---:|---:|---:|---:|
|主因|2|7|0|0|0|2|2|
|副因|0|2|0|1|0|10|3|

### 両調査の内訳と合計

|集計|A 委譲|B 添字・多段|C スクリプト|D 浮動小数点|E サイズ等|F 文字の接続|G その他|
|---|---:|---:|---:|---:|---:|---:|---:|
|training2 9問 主因|1|3|0|1|0|3|1|
|training2 9問 副因|5|2|0|0|0|5|2|
|training3d 13問 主因|2|7|0|0|0|2|2|
|training3d 13問 副因|0|2|0|1|0|10|3|
|計22問 主因|3|10|0|1|0|5|3|
|計22問 副因|5|4|0|1|0|15|5|

合計は原因を調べた22問の分布。異なる抽出条件のため、この比率を全質問の失敗率には換算できない。G の内訳は値の由来の消失とリセット・候補選抜の制限で、関数開始位置の不一致は0件。

### training3d の対象15関数

「一致 / 参照 / 結合」は数量 ID に対するラベル数、直接参照の延べ件数、WASM が返した結合行数で、いずれもその質問でバイナリ全体を数えた。数量 ID が空なら照合前のため0となる。「保存」は対象の項目ラベル用書き込み行数。「形状」は64件に絞る前の順位と正の形状の総数。対象15関数に最終的な項目ラベル加点や形状上位64件への採用はなかった。

|番号|関数|シンボル|row.function|命令数 / 走査|手動 / 全体|一致 / 参照 / 結合|保存|形状|
|---:|---|---|---|---:|---:|---:|---:|---:|
|1|`SetEarthSpaceFighterArmour`|`0x9a758`|`0x9a758` ✓|33 / 33|— / 0|0 / 0 / 0|2|— / 61|
|2|`AddTopScores`|`0x68578`|`0x68578` ✓|84 / 84|— / 147|3 / 4 / 17|0|— / 61|
|3|`DecreasePlayerShields`|`0x54024`|`0x54024` ✓|60 / 63|— / 107|3 / 7 / 27|0|— / 760|
|4|`AddPowerupEnergyToPlayer`|`0xc9ea0`|`0xc9ea0` ✓|43 / 43|— / 71|2 / 5 / 13|0|— / 760|
|4|`DecreasePlayerEnergy`|`0x54a80`|`0x54a80` ✓|41 / 41|— / 71|2 / 5 / 13|0|— / 760|
|5|`AddWeaponAmmo`|`0xc9d44`|`0xc9d44` ✓|84 / 87|— / 75|1 / 1 / 2|0|— / 760|
|6|`IncTeamScore`|`0x11dee0`|`0x11dee0` ✓|11 / 11|— / 274|4 / 4 / 12|0|— / 760|
|7|`idInventory::UpdateArmor`|`0xe88c0`|`0xe88c0` ✓|40 / 40|— / 0|0 / 0 / 0|2|442 / 653|
|8|`idWeapon::ResetAmmoClip`|`0x12c7ec`|`0x12c7ec` ✓|4 / 5|128 / 173|31 / 51 / 214|0|166 / 653|
|9|`JSBSim::FGPropulsion::ConsumeFuel`|`0xd3f4b0`|`0xd3f4b0` ✓|430 / 430|— / 246|52 / 109 / 421|1|1684 / 2296|
|10|`Freescape::FreescapeEngine::takeDamageFromSensor`|`0xaa50`|`0xaa50` ✓|23 / 23|— / 95|2 / 2 / 6|0|— / 90|
|11|`resetScores`|`0x99c0`|`0x99c0` ✓|16 / 16|— / 72|2 / 2 / 4|0|— / 112|
|12|`level_score_update`|`0x27680`|`0x27680` ✓|65 / 65|— / 183|3 / 5 / 19|0|— / 94|
|12|`set_score_update`|`0x29460`|`0x29460` ✓|55 / 56|— / 183|3 / 5 / 19|0|— / 94|
|13|`Server::resetScore`|`0x70e8`|`0x70e8` ✓|22 / 22|— / 64|0 / 0 / 0|0|— / 88|

全15関数でシンボル入口を照合した。ELF の末尾に1～3語の差がある場合も、対象命令はすべて走査範囲内にある。freescape は Mach-O の次の入口 0xaaac までを数えた。最大は430語で M:25,996 と J:19,81 の上限16,384語に達しない。

## training3d の命令別根拠

### 1. astromenace q0 アーマー

**F、次いで G。** 辞書10–33行に対応する数量がなく、手動は候補0件。0xba861 の `4_Armor:`、0xc0ab2 の `armour`、0xc01dc / 0xc0219 の耐性関数の引数エラーはあるが、対象関数での文字参照は空。0x9a77c / 0x9a788 で `GetHullResistance` / `GetSystemsResistance` を呼び、0x9a784 / 0x9a78c の `str s0` が x19（元の x0）の +0x248 / +0x24c に結果を保存する。書き込みは2件（mod=32）。M:547–548 の戻り値ノードであり、同じ項目からの増減でも引数の直接保存でもない。両方とも形状 −0.01 で M:829–831 を通らない。後続の 0x9a7b0 / 0x9a7c0 はテクスチャの添字付き格納。正解の `SetEarthSpaceFighterArmour` は装甲のプリセットに応じて耐性係数とテクスチャを設定する。現在の装甲残量を減らす処理はこの関数にはない。

### 2. astromenace q1 スコア

**B、次いで F。** 0x685c4–0x685c8 で x20 に 0x178620 を作る。0x685d8 で `ldr w26,[x20]`、0x685dc で w19 と比較、0x685f8 で `str w19,[x20]`、0x685fc で古い値を w19 に回し、0x68620 で4進め、0x68628 から戻る。もう一方は 0x68650 で基底をロードし、0x68654 / 0x68674 で +0x4f8 を読み書きし、0x6869c で0x84進め、0x686a4 から戻る。M:292–308,330–333 の後方分岐先では複数回定義される x20 と w19 を保存しない。いずれの表でも項目行が出ない。挿入・繰り下げという処理も単一カウンタの増減と異なる。score の3種類の一致のうち `3_SCORE`（0xbd23d）の参照元は **直後の別関数** 0x686c8。`TopScores`（0xc1242）の参照元も 0xa9a68 / 0xaa954。対象内に一致はない。

### 3. descent3 q0 シールド

**B、次いで F。** 0x54024–0x54044 で入力インデックス i から `(17i × 4 − i) × 8 = 536i` を作り、0x27f788 からのポインタに足す。0x54050 で +0x88 の符号付き半語 j を読み、0x54058–0x54064 で別の基底に `5³ × 8j` を足す。0x54068–0x54070 の `ldr s1 / fsub s1,s1,s0 / str s1` が +0x7c を減らす。0x54074–0x5407c は最初の配列の +0x5c への加算。M:720–726,735–739,557–571 は倍率付き添字の定義を保持できず、最初の 0x54044 で合成した基底が M:413 の固定項目の条件を満たさない。残った形状用の保存は 0x540cc / 0x540e4 の1バイト定数だけで各 −0.95。単純な `fsub` は M:665–666 の対象。shield の一致3種の例 `Shield`（0x1fdf60）は 0x6a0c0 で参照され、対象内にはない。

### 4. descent3 q1 エネルギー

**B、次いで D・F。** 辞書21行で stamina に対応し、`Energy`（0x1fdf68）を 0x6a0c0 / 0xcd40c 等で拾う。以下の両関数には文字参照・保存行・形状ともない。

* `DecreasePlayerEnergy` は 0x54a84–0x54aa4 で同じ536バイト刻みのアドレスを作る。0x54aa8 / 0x54aac で +0x60 / +0x68 をロードし、0x54ab4 / 0x54ab8 で s0 を加算・減算、0x54abc / 0x54ac0 で戻す。M:413 で添字付き基底が拒否されるのが先で、単純な浮動小数点減算はサポート範囲内。
* `AddPowerupEnergyToPlayer` は 0xc9ee0 で引数に基づく保存先 x1 を作り、0xc9ee4 で +0x68 を読み比較する。0xc9f08 の別の読み出しから 0xc9f28 で x2 を作り、0xc9f2c の `ldr s30,[x2,#0x68]` と 0xc9f30 の `fmadd s30,s28,s29,s30`、0xc9f38 の `fcsel` を経て 0xc9f3c の `str s30,[x1,#0x68]`。係数の読取 0xc9f24 もレジスタ添字で M:595 の対象外。M:668–671 は乗算側の由来を落とす。x1 と x2 の添字が等しい保証もないため、この経路を同一欄の引数加算と断定できない。

### 5. descent3 q2 弾薬

**B、次いで F。** 0xc9d60 で536バイト刻みの基底、0xc9d64 でそこから +0x3c を取得。0xc9da8–0xc9dc8 でプレイヤー i と武器 k の `base + 536i + 2k` を作り直す。0xc9dd0 の `ldr w0,[x7,x3,lsl #2]` が上限、0xc9dd4 の `ldrh w3,[x1,#0xac]` が現在量。0xc9dd8–0xc9de0 で空きと w2 の小さい方を選び、0xc9de4 の `add w3,w3,w0`、0xc9de8 の `strh w3,[x1,#0xac]` で保存する。M:413,595,720–726 に加え 0xc9e80 から 0xc9da4 に戻る辺で M:332 の消去もある。書き込み行は空。辞書18行の一致は `MassDriverAmmo`（0x203480、参照元 0x1a6e84）のみ。対象の2参照は 0x1fa760 の診断書式と 0x2032f8 のソースパスである。

### 6. descent3 q3 スコア

**B、次いで F。** 11語のうち 0x11dee4 の `sbfiz x3,x0,#1,#32` と 0x11deec の `add x0,x3,w0,sxtw` で3倍し、0x11def8 の `add x2,x2,x0,lsl #3` で24バイト刻みにする。0x11defc の `ldr w0,[x2,#0x14]`、0x11df00 の `add w0,w1,w0`、0x11df04 の同所への保存。M:735–739,720–726 による変化を M:413 が受け付けず、M:559–569 の加算の左右交換に必要なロードがない。score の一致4種に `SCORE`（0x201338、参照元 0xad5e8）と `CTFScore1`（0x202a60、参照元 0xc2e2c）がある。対象は無参照。274候補の先頭200件に入らない。

### 7. dhewm3-doom3 q1 アーマー

**F、次いで G。** free、数量 ID 空、候補0件。`player_armor`（0x283d40）、`updateArmorHealthAir`（0x283d78）はあるが対象に参照なし。0xe88d4 で +0xc を読み、0xe8900 で +0xb0 から量を読み、0xe8910 で `sub w3,w3,w5`、0xe8918 で `csel`、0xe891c で +0xc に戻す。M:573–577,728–731 が減算と選択を残す（mod=10、how=0）。この項目の形状は0.23。0xe8920–0xe8934 の別の時刻計算が +0xb4 に入り、形状0.44で関数を代表する。M:829 の選抜後は653件中442位、64位は1.73。入力の認識、更新対象の特定、64件枠を別に評価する必要がある。

### 8. dhewm3-doom3 q2 弾薬

**G、次いで F。** 正解は4語のリセット関数。0x12c7f0 の `mov w1,#-1` と 0x12c7f4 の `str w1,[x0,#0xd64]` で定数を保存する。M:379 はゼロのみを特記し、M:392 はリテラルをラベル付き書き込み一覧から除く。形状は1.08で166位。ammo の一致31種・参照51件の中には `ammoInClip`（0x287bf0、参照元 0x536a0）があるが、対象内にはなく、項目結合による加点もない。標準40件では見えず、詳細は **128 / 173位**。理由は `called-by-match:8` のみ。−1 が通常の残弾量を指すとは断定しない。

### 9. flightgear q0 燃料

**A、次いで B・F。** 0xd3f78c の `blr x1` の戻り値を 0xd3f7a8 の `fdiv d15,d0,d31` で分配し、0xd3f7c4 で d0 に渡す。0xd3f7c8 の `ldrsw x0,[x24,x0,lsl #2]`、0xd3f7cc の `ldr x0,[x1,x0,lsl #3]` でタンクを選び、0xd3f7d0 で `bl 0xd89490`。別の配列からも 0xd3f94c–0xd3f954 で同じ呼び出しを行う。`FGTank::Drain` が 0xd894a8 で +0x118 を読み、0xd894bc の `fsub d0,d14,d0` と 0xd894c4 の条件分岐を経て、条件成立時は 0xd8954c で `str d0,[x0,#0x118]`。対象の `ConsumeFuel` 内で観測した +0xf1 の1バイト保存はこの倍精度量と別物である。M:595 が添字を落とし、M:217–234,515–549 は呼び出し先の更新を親関数に移さない。形状は0.24の1,684位で、64位は1.93。fuel の一致52種、参照109件には 0x128f188 の `fuel-pump`、0x128f280 の `/controls/fuel`（ともに 0x5a8cc4 で参照）があるが、対象関数は無参照。

### 10. freescape q0 シールド

**B、次いで F。** 元のプラグインを `llvm-nm-18 -n -C` で照合し、0x781dd のデータシンボルが `Freescape::k8bitVariableShield` であることを確認した。正解の入口は 0xaa50 のまま、質問を HP からシールドに訂正した。0xaa64–0xaa70 でこの1バイトを半語のキーとして準備し、0xaa74 で +0xc20、0xaa7c で `HashMap::lookupAndCreateIfMissing` を呼ぶ。0xaa80 で元のオブジェクトの +0xca0 から配列を読み、0xaa84 で `ldr x8,[x8,w0,uxtw #3]`。M:595,619,647–653 で戻り添字からのポインタが失われ、0xaa8c–0xaa94 の `ldr w9,[x8] / sub w9,w9,#1 / str w9,[x8]` が行にならない。

辞書20行でシールドは `shield` に一致した。再走査で **一致2種、参照2件、結合6件**。0x71087 の初期値ログは 0x440a8、0x71bd6 の増加ログは 0x49ac8 が参照する。後者は 0x49d54–0x49d64 で同じハッシュ検索と添字ロードを経て4バイト値を読み、0x49d6c–0x49d70 でログ文字を指定する。結合は前者1件、後者5件。後者の +0xca0 は8バイトの配列ポインタで、+0xc20 はアドレス、4バイトの +0xa1c は別の比較（0x49d24）に使う。いずれもキーで選んだ要素の4バイト値を対象の減算と結び付けられない。対象内の文字参照・項目書き込み・ラベル加点は0件。別関数の文字が正しい要素に届かないため、F を副因とした。手動は95候補中に該当なし、自動も圏外。

### 11. gltron q0 スコア

**B、次いで F・G。** 0x99c4–0x99dc でポインタ列から個数と配列を読み、0x99e4 の `umaddl` で終端を計算。0x99e8 の `ldr x1,[x0,#8]`、0x99ec の x0 への0x18加算、0x99f0 の `str wzr,[x1,#4]`、0x99f8 の後方分岐。M:303–308,332 でループ入口に x0 が残らない。復元できてもゼロは M:392 の制限を受ける。

score の一致2種のうち `c_resetScores`（0x311c0）は 0x8844 の登録処理で参照される。0x8878–0x8888 で x1 に関数 0x8510、x0 に文字 0x311c0 を組にして渡す。その関数の 0x851c が `bl 0x99c0`。J:179–190 のルート伝播や M:889–949 の局所窓だけでは登録文字からラッパーの呼び出し先に届かない。もう一つの `show_scores`（0x32b98）は 0x17d80 が参照。ネイティブの更新命令まで実在する。

### 12. neverball q0 スコア

**A、次いで B・F。** score に合う3種のうち `Score`（0x38410）は 0x22a00、`Scores/`（0x386e8）は 0x9300 等の参照。両対象に文字参照・項目書き込みはない。

* `level_score_update` は 0x276d4 / 0x276f0 で x19 の +0x2ec / +0x70c を x0 に作り、0x276dc / 0x276f4 で `score_time_insert` を呼ぶ。0x27708 / 0x2770c は +0xb2c を `score_coin_insert` に渡す。
* `set_score_update` は 0x29498 で `array_get`、0x294c0 / 0x294c8 で +0x70 を `score_coin_insert`、0x294dc / 0x294e0 で +0x490 を `score_time_insert` に渡す。
* 0x26fb8 で x0 を x21 に保存し、0x26fdc / 0x26fe0 で +0x40c / +0x41c に書く。もう一方も 0x27080 / 0x27084 で同じ2項目を保存。M:221 の `v.v` 判定が変位付き引数を除き、M:547 の戻り値ノードにはコンテナの要素情報がない。表示上も記録の挿入と得点の加算を区別する。

### 13. pong2 q0 スコア

**G。** 0x70f0 で x0 を x2 に移し、0x7104 で `str xzr,[x2,#0x1b88]`、0x710c で `str wzr,[x2,#0x1b90]`。0x7110 でラウンド、0x7120 と 0x713c で両側の得点を UI に通知する。ゼロ保存そのものは関数内にある。M:379,392 で統計だけが残り、8バイトと4バイトの形状は −0.73 と −0.02。M:829–831 で選ばれない。stripped の `strings -a -n 3` で score の英字部分一致は0件。数量 score の一致も0件で、文字をつなぎ損ねたという根拠はない。幅8のゼロを独立の2項目と推定するには別の読取証拠が必要になる。

## 改善候補の優先順位

順位は改善できそうな証拠の範囲が広い順。括弧は training2 と training3d の順に、該当する質問を重複なしで数えた。案同士には重複がある。対象数は上位40の増加予測ではない。両調査に含まれる合計22問のうち、1問は既に手動上位40にある。すべて共通 C++20/WASM で処理し、JS は既存の入力語彙データ、バッチ入出力、表示、スケジューリングの範囲に保つ。製品名、固有の語、関数名、アドレス、変位、データキーを本番の条件に使わない。

1. **配列要素の読み書きの照合（4 + 9 = 13問）**。training2 の B のうち取引時の間接文字キーを除く4問、training3d の B 主因7問と委譲先選択2問。まず同じ関数内で、根・ロード段階・添字の定義・拡張・倍率・固定変位・アクセス幅を持つアドレスを表現する。レジスタ添字のロードと、別命令でアドレスを合成したロードを扱う。更新量に使う演算とアドレス計算を分け、同じ要素への読み戻しと保存を優先する。ループでは初期値と単調な歩幅が確認できる場合だけ要素間の関係を保持する。別の添字や別の親は未知のままにする。幅、符号拡張、桁あふれを含む式の同値化には EP の機械検証要件を適用する。参考は [LLVM のアドレス計算とメモリ参照の区別](https://llvm.org/docs/GetElementPtr.html)。
2. **引数・戻り値の読み書き要約（6 + 2 = 8問）**。A 主因と副因に対応する。M:217–234 の経路を使い、部分オブジェクトの変位、参照の深さ、定数選択子、引数から戻る参照、書き込み幅と入力元を小さな要約にする。直接呼び出しと末尾呼び出しから始め、再配置で一意に確定できるスタブに広げる。仮想呼び出し、複数実体、未解決の外部呼び出しは不明を保持する。呼び出し側には「変更を依頼した」と示し、保存命令への根拠を残す。参考は [CodeQL の間接参照と関数間データフロー](https://codeql.github.com/docs/codeql-language-guides/analyzing-data-flow-in-cpp/) と [LLVM の Mod/Ref](https://llvm.org/docs/AliasAnalysis.html)。
3. **質問語とラベルを項目へ接続（3 + 2 = 主因5問、登録経由などに波及）**。防具量に関する一般語を扱う。船体・疲労のような近い語は弱い証拠に限定し、係数・上限・設定・現在値を区別する。文字オブジェクトと再配置、同じレコードの識別子、登録時の名前とコールバックの対を追う。M:889–949 の窓を無条件に広げない。F は副因を含むと20問に現れるが、無関係な表示文字も多く、語彙追加だけで20問を救える根拠はない。原因分析対象で入力未認識の3問のうち、既存の正解形状が64件内にあるのは1問だけである。
4. **初期化と通常更新の区別（1 + 3 = 4問）**。training2 の複数スコア消去と training3d の定数による3件のリセット。M:379,392 で落とす定数保存を弱い別証拠として保持し、同じ場所の読み取り、通常更新、登録文字のいずれかが独立に一致する場合に限定する。ゼロや負の定数だけで候補を出さない。幅の異なる一括クリアやコンストラクタの誤検出率を測る。
5. **形状の選抜とラベルの再照合（2 + 1 = 3問）**。training2 のスコア・HP、training3d の防具更新で、弱い代入または別項目が代表になる問題を調べる。同じ関数の更新と代入を少数ずつ分けて保持し、名前・読取位置の裏付けを得た項目のみ再照合する。上位64件の無条件な拡大は避ける。形状だけで何の値かは断定しない。
6. **呼び出しをまたぐスタック値の合流（2 + 0 = 2問）**。HP の退避値消失が直接の対象で、スタミナの一時コピーの追跡も補助する。既知のフレーム範囲・幅を持ち、アドレスが外部に渡らず、別名書き込みが否定でき、全到達経路で一致するスロットだけを保つ。部分上書き、未解決の別名、間接呼び出しへのアドレス渡しは無効化する。参考は [LLVM MemorySSA の合流と上書き](https://llvm.org/docs/MemorySSA.html)。
7. **浮動小数点の融合積和の由来（1 + 1 = 2問）**。加減算の元と掛け算の両入力を別に残す。係数付きの変化と直接の引数加減算を区別する。符号・NaN・丸めが変わる式の書き換えは不要。1問は既にラベルでヒットし、もう1問は添字の解決が先に必要。単純な浮動小数点加減算を一律に強める根拠はない。

**C と E の限界**　コーパス選定時に C の実例があった。0ad のゲーム内の数量更新は SpiderMonkey 上の JavaScript が担う。ネイティブの `CNetServerTurnManager::SetTurnLength` はマルチプレイヤーのネットワークコマンドをまとめる時間間隔の設定で、ゲーム内の数量更新とは目的が異なる。レビューでこのアプリを除外したため、現行の分母や原因集計には含めていない。

残る分析対象22問では、更新本体がスクリプトやバイトコードにしか存在する証拠はなかった。イベント通知や登録と実際の更新を区別する。ネイティブ側にディスパッチしかなければ、示せるのは境界までである。バイトコード側の更新本体をネイティブの命令として順位付けしない。全35関数に独立した入口と実体があり、上限を引き上げる根拠もない。これは対象外の関数や他のアプリの網羅性を示さない。

**検証方針**　最初に小さな添字付き増減、複数段のロード、入力未認識で既存の形状を使えないケースを個別に試す。負例には異なる添字、別の親、競合するルート、定数初期化、ログ用一時コピー、非一意の呼び出し先、更新と表示だけの関数の混在を置く。`tests/member-{shape,label-scan,label-rank}.test.mjs` と `tests/wasm-auto-rank.test.mjs` の境界、形状だけで自動目的を作らない規則、固定分母を維持する。バッチ上限・打ち切りの明示、キャンセル、ネイティブとブラウザ・worker の一致、手動 JS と自動 WASM 必須の挙動も検証対象とする。

## 再現条件と証拠

* 計測時の `js/core/hex-engine-wasm.js` の SHA-256 は `d77783d8d9354507107e34c52f48cafddd3c531b8e014059885213be9e3aa039`。評価器の engine はその先頭12文字。`wasm/hex_engine.wasm` は `8f4ff6e48fa45a0aac72d4760317ad1427f7e4d71536d84f4f98292a1b04a0f5`。基準ソースから一時生成した2ファイルを使用した。ローカル Chromium 測定で、デプロイや CI の証明には使わない。
* Ubuntu LLVM 18.1.3、Python 3.14.7、Node v22.23.5、Playwright 1.66.1、Chrome for Testing 161.0.8219.4（1260）。training2 の5件のアーカイブ組はビルダーのハッシュ、関数名とアドレス、最終 SHA-256 を確認。展開用の一時ディレクトリだけをアーカイブごとに分離し、元の抽出関数が固定名にストリームで書いたファイルを保存した。外部バイナリの実行なし。
* 標準コーパスの初回は OpenMW のロードで `scenarios-io.mjs:11` が30秒でタイムアウトした。失敗分を欠測として採用せず、同じ評価器で再実行した。再試行時の `phase2-wait.cjs` は Playwright の新規コンテキストの既定待ち時間だけを600秒にする。成功した各標準計測の生 JSON を `phase2-default/` に揃え、公式 `--results` で集計し直した。training2 の詳細200件は既定のハーネスをそのまま使用した。5アプリとも標準・詳細で成功し、最終集計の failed は空。
* `/tmp/pinpoint-3d-scratch/` の `baseline-bainary-test.json`、`baseline-phase2-9.json`、`baseline-detail-<app>.json` は順位の一次資料。`phase2-named/<app>/` に source、ELF の symbols、nm、sections、strings、各アドレスの .s を保存。`phase2-probe-<app>.json` は別のブラウザで同じサービスのラベルインデックスを再走査した診断値。`complete=false` は pioneer と redeclipse で観測した。対象外では Mach-O の開始位置間隔が pioneer の 0x10023be30 で19,891語、redeclipse の 0x1001dc1ac と 0x1002a5398 で65,271語、63,533語であり、J:81 の打ち切り条件を満たす。両者でも今回の対象関数の走査範囲と行は確認した。全バイナリの網羅性は主張しない。最初の診断再走査は J:134–136 でオフセット頻度を二重計数するため、そこからの再採点値は破棄した。文字列・結合・保存行と形状順位は頻度を使わない。pioneer はカウンタを独立させて再走査し、燃料の生ラベル点37.423を得た。公式手動理由37と一致する（丸めは `js/rank.js:872–875`）。training2 の順位表は別プロセスの公式値。
* `phase2-counts` は独立の命令数、`phase2-facts.txt` は正確なシンボル範囲のバイト列に対してリポジトリの C++ Scanner を実行した結果、`phase2-trace.txt` は合流時の診断記録。これらは順位の再計算には使わない。

training2 と bainary-test の主要コマンド（リポジトリのルートから実行）

```sh
S=/tmp/pinpoint-3d-scratch
C=/tmp/pinpoint-3d-corpus
P=/tmp/pinpoint-3d-scripts
A=bzflag,pioneer,redeclipse,openmw,openarena
export TMPDIR="$S/phase2-temp"
export PLAYWRIGHT_BROWSERS_PATH=/home/zeus/.cache/ms-playwright
export CHROMIUM_PATH="$PLAYWRIGHT_BROWSERS_PATH/chromium-1260/chrome-linux64/chrome"
python3 -I "$P/build-phase2.py" --out "$C" --cache /tmp/pinpoint-3d-cache --set training2 --only "$A"
python3 -I "$P/phase2-dis.py" | tee "$S/phase2-counts"
node scripts/eval-pinpoint-ground-truth.mjs --binary tests/.real-fixtures/bainary-test --overview --out "$S/baseline-bainary-test.json"
node scripts/eval-pinpoint-corpus.mjs --corpus "$C" --set training2 --only "$A" --jobs 1 --timeout 600 --out "$S/baseline-phase2-9.json"
for a in openarena redeclipse pioneer bzflag openmw; do
  f="$C/training2/$a"
  node scripts/eval-pinpoint-ground-truth.mjs --binary "$f" --truth "$f.json" --limit 200 --overview --out "$S/baseline-detail-$a.json"
done
node --require="$P/phase2-wait.cjs" scripts/eval-pinpoint-ground-truth.mjs --binary "$C/training2/openmw" --truth "$C/training2/openmw.json" --overview --out "$S/phase2-default/openmw.res"
node scripts/eval-pinpoint-corpus.mjs --corpus "$C" --set training2 --only "$A" --results "$S/phase2-default" --out "$S/baseline-phase2-9.json"
```

`--results` にはスタンドアロンの標準40件実行と同じ JSON が各アプリ名の .res として必要。OpenMW 以外の4件は公式コーパスの一時ファイルから退避した。再現時は各アプリに `--limit 40 --overview` を指定して作成できる。


### training3d の再現と診断

標準順位は提供済みの `baseline-training3d.json` を使用した。13入力の SHA-256 は同 JSON と実ファイルを照合した。手動圏外8アプリはキャッシュ内のアーカイブごとにサイズと SHA-256 を検査し、専用の空ディレクトリへ対象の通常ファイルだけを固定名でストリーム抽出した。実行はしていない。ELF 7件はデバッグシンボル、Mach-O 1件は名前付き本体を使用した。正解表の関数名・アドレスと `llvm-nm-18 -n -C` の一致を確認し、`llvm-objdump-18 -d --start-address=… --stop-address=…` の行数を照合した。文字列は stripped 入力の `strings -a -n 3 -t x` とセクション、ブラウザの参照行を照合した。

作業用スクリプトが残っている環境では次の手順で各シンボル範囲を確認できる。新たに取り出す場合は空の保存先を使う。先頭の2行は入力選択とシンボル取得、後半は命令数と文字列の照合である。

```sh
python3 -I "$P/p3-meta.py"
python3 -I "$P/p3-extract.py"
python3 -I "$P/p3-dis.py" pong2 gltron neverball astromenace descent3 dhewm3-doom3 flightgear freescape | tee "$S/p3-counts"
# 個別の確認例
N="$S/phase2-training3d-named/descent3"
llvm-nm-18 -n -C -S "$N/symbols" | grep IncTeamScore
llvm-objdump-18 -d --start-address=0x11dee0 --stop-address=0x11df0c "$N/source"
llvm-readelf-18 -S "$C/training3d/descent3"
strings -a -n 3 -t x "$C/training3d/descent3" | grep -i score
```

**新規構築時の制約**　基準版の `scripts/build-pinpoint-corpus.py:21,206–207,244` の `SETS` には `training3d` と `holdout3d` がない。コマンドラインの選択肢と `build()` 内部の両方で検査するため、`--set all` でも内部検査を通らない。ゼロから再構築するには Phase 1 の検証器のように実行時に `SETS` を拡張するラッパー、または相当する独立スクリプトが必要。上の作業用スクリプトは既存のキャッシュと入力を使うシンボル照合用である。

基準版のコーパス評価器は `--set training3d` を受け付けない。標準値を独立に再測定する場合は、専用の training3d 限定 fixture を先に作り、その中の全件を指定する。出力の set 表示は all になる。次はビルド済み入力を使う手順で、元の全体 fixture を直接評価器に渡さない。

```sh
python3 -I -c 'import json,sys
apps=[a for a in json.load(open("tests/fixtures/pinpoint-3d-apps.json"))["apps"] if a["set"]=="training3d"]
assert len(apps)==13
json.dump({"apps":apps},open(sys.argv[1],"w"))' "$S/p3-train-only.json" &&
node scripts/eval-pinpoint-corpus.mjs --fixture "$S/p3-train-only.json" --set all --corpus "$C" --jobs 1 --timeout 600 --out "$S/p3-recheck.json"
```

詳細測定は前述の環境変数を引き継ぎ、次のコマンドに作業用の `--require="$P/p3-probe.cjs"` を node の直後に付けた。各ページの既定タイムアウトを600秒にし、公式の measure 完了後に同じページの WASM インデックスを独立の頻度カウンタで再走査する。順位と理由は measure の返り値をそのまま使った。下記の通常コマンドで順位を、診断付きでは追加で `.json.probe` の走査範囲・参照・形状・結合を取得できる。torcs は成功例との対照用。9件すべてで `complete=true`。解析結果は `phase2-training3d-named/<app>/`、`p3-counts`、`p3-facts.txt`、`p3-detail-<app>.json` と同名の診断ファイルに分けた。freescape は訂正後の `p3-detail-freescape-shield.json` と、同じ正解表で再測定した `p3-check-freescape-shield.json` およびその `.probe` を使用した。作業用スクリプトと中間出力は一時ファイルであり、リポジトリには含めていない。

```sh
for a in astromenace descent3 dhewm3-doom3 flightgear freescape gltron neverball pong2 torcs; do
  f="$C/training3d/$a"
  node scripts/eval-pinpoint-ground-truth.mjs --binary "$f" --truth "$f.json" --limit 200 --overview --out "$S/p3-detail-$a.json"
done
```

### 測定 JSON の SHA-256

|測定|SHA-256|
|---|---|
|baseline-bainary-test.json|`99e98e11057f7af24fdfc524179d50725694ab89d2e5ea2fd757a5eadeb4fd60`|
|baseline-phase2-9.json|`0efc32256b9b47aa26a948c4167969ad1eca0a7a86df1ceaa0f50efb1c20135a`|
|baseline-training3d.json|`a6e24454244433963fc6b5e1592f534e81873c5310d6e85f7557a4527a4364ca`|
|baseline-training3d-v1-24apps.json|`f90395254a4b64e06391e717db88fac59dd890894bcf244fe47f18fc87935230`|
|p3-detail-freescape-shield.json|`803aa9cd824f75069c2d9c7df62268798e9117c158c4f5eba024b147288e98ea`|

### バイナリの SHA-256

|入力|SHA-256|
|---|---|
|bzflag|`e2a70afe0c0b25bf053ae9c8a15436fbe355b36dea3f55e62ed1193e15837d3a`|
|pioneer|`36d578e1cfd9a1ff8d424082e31c6cf51b3b8b6f1a7517fd56ca271df7caffee`|
|redeclipse|`5b2110d6878859340f525c29e703e7e8f43f3bd31aff9faa8ac149e10672d955`|
|openmw|`60af2eafc17505ebe02a5bf2b820a0bf1617000527043527e755ca8dd2e067b3`|
|openarena|`6bcfff18183be876845fa87b5c259c4a320bb7cd47f11acaa9330ff1fbce8511`|
|bainary-test|`b722a2a9c5162eb1a9972e8636ea94f00ba7cb5674c3352ab3247a2ec79431b8`|
|astromenace|`843c4cfac6f6e294c29f2bbafdc7d94d35c25abb3cd787a9ffaa9401c776e9ef`|
|bladerunner|`a46bed18c0f3056d5e094d5c62835882cc9961f9d6348f72e61ba4e75b18abb1`|
|briquolo|`3332d01a145c32b16ea70e15fc3d526eaef5b10c47d1dc39fcbf75398d94a820`|
|descent3|`71bad1704d12c1baed683bd43b4f2e362e88125b5fb0e0a87d4c0ac6d50c0ada`|
|dhewm3-doom3|`a8477ac748112eba477f7ba47db83405a3b2d12a32be7db8321e8daa4748620e`|
|extremetuxracer|`a9ccf853719bc23664857781fe8937914605e76fdc1b9a69f671e00f8023aca4`|
|flightgear|`827b06818421ace780455aa10db0837918144d03bb60e448c5c3a56d8ad854aa`|
|freescape|`67b4b474eb02b891efd5c1ccfb1dbd83d7de58fea7a16c0540bf00f996df09bf`|
|gltron|`f1ce8ca91096a2f44594617a6aa576daf959cb69bdcfd473f2dc24254006cb54`|
|neverball|`05a7fb2d1bf35905fda5dc5931f6538a061bf4ffc4a6cfe778a808add0b10426`|
|pong2|`6539ec6f363604a3865bc7bb62df3645e057273574692a7bd2b8a776d6b397fc`|
|serious-sam-tfe|`748a89b21b120ed7ce32ab2a77e64e6f80b5b3e8526b6982fa3029f7e8ab13ea`|
|torcs|`39b2b009152001b2195ab90275e2e3b0311a3b233250c4335745cbd3e89cd9b4`|
