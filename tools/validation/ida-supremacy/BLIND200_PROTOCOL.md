# Blind 200 可読性ベンチマーク標準手順書 (`BLIND200_PROTOCOL`)

## 1. 目的と位置づけ

**Blind 200**（Condition 13）は、ARM64 デコンパイラ出力の可読性を **IDA Pro 9.1 (Hex-Rays)** と **Hex** で匿名比較し、**Hex の勝ち + 引き分けが 60% 以上（`>= 120 / 200`）** を達成しているかを継続的に計測するベンチマークである。

- **LLM 判定の役割**: 各開発ラウンド（PR / リリース候補）における高速・再現可能な回帰計測ゲート。
- **人間レビューとの関係**: `docs/HEX_ARM64_POST_ROADMAP_COMPETITIVE_SUPREMACY_ARCHITECTURE.md` および `docs/SCPA_FUNCTIONAL_ACCEPTANCE.md` が定める「外部の盲検人間可読性評価」を代替するものではなく、人間評価前の定量的・継続的スクリーニングとして運用する。

---

## 2. 固定 200 関数の分母ルール（不変原則）

1. **分母の固定**: 対象 200 関数は `tools/validation/ida-supremacy/blind200-manifest.json`（`schema: "hex.ida-supremacy.blind200-manifest.v1"`）としてリポジトリに固定し、**一度確定したら原則として変更しない**。ラウンド間の比較は必ずこの同一 200 関数で行う。
2. **母集団定義**: `benchmarks/public/codefuse-arm64/manifest.json`（160 ケース）のうち、`aggregate-round.mjs` と同一の `isUserFunction` 条件（CRT 関数・`_`/`sub_`/`.` 開始・ARM64 マッピングシンボル `$x/$a/$d/$t` を除外）を満たし、IDA・Hex 双方が出力を持つユーザー関数（Run `46660093553` 基準で 7,744 関数）。
3. **層化抽出仕様**:
   - 10 個の `compiler × optimization` バケット（`clang/gcc × O0/O1/O2/O3/Os`）× デバッグ情報有無（`-g` / `no_g`）の **計 20 層 × 各 10 関数 = 200 関数**。
   - 決定論的 PRNG（`xoshiro128**`）と固定シードを用い、関数名重複・カテゴリ偏りを抑え、非自明関数（`bodyLines >= 5`）を中心に選定する。
   - 誤上書き防止のため、`generate-blind200-manifest.mjs` は `--force` 指定なしでの上書きを禁止する。

---

## 3. 盲検化・サニタイズ仕様

`prepare-blind200.mjs` はペア提示ファイル（`blind-pairs-*.json`）と解答キー（`answer-key-*.json`）を厳密に分離して出力する。

1. **ペア提示ファイルの制約 (`hex.ida-supremacy.blind200-pairs.v1`)**:
   - `items` は `{ pairId, codeA, codeB }` のみを含む。**`functionName`, `caseId`, `address`, ツール名は含めない**。
2. **サニタイズ規則**:
   - IDA 側の `/* Function: <name> @ 0x... */` およびファイル冒頭メタデータコメントを除去する。
   - Hex 側の `/* hex: ... */` 識別コメントを除去し、`__hex_*` / `__HEX_*` 識別子を中立名 `__decomp_*` / `__DECOMP_*` へ置換する。
   - **関数前定義（preamble: `typedef`, `#define`, `#pragma`, `extern` 等）はデフォルトで保持する**（プロンプト 8 の敗因 `preamble` を正確に評価するため。補助比較用として `--sanitize-mode strip-preamble` も利用可能）。
3. **Fail-Closed リーク検査**:
   - 出力前に `codeA` / `codeB` にツール固有文字列（`Hex-Rays`, `IDA Pro`, `hex_engine` 等）が残っていないことを検証し、検出時は即エラー終了する。

---

## 4. 判定モデル・パラメータ・チャンク分割

1. **モデルとパラメータ**:
   - 同一ラウンド内およびラウンド間比較では **同一のモデル ID とバージョン** を固定し、レポートに必ず記録する。
   - **`temperature: 0`**（利用可能な場合は `seed` も固定）を設定し、構造化 JSONL で出力させる。
2. **チャンク分割と独立セッション**:
   - 200 ペアを **20 ペア × 10 チャンク** に分割し、各チャンクを独立したセッション（会話履歴の引き継ぎなし）で評価する。
   - 1 チャンク 20 ペアに制限することで、コンテキスト長劣化および順序バイアス（primacy / recency bias）を抑制する。
3. **判定回数（2 パス A/B 反転の必須化）**:
   - 位置バイアス（「常に A を選びやすい」等）を相殺・検出するため、必ず **2 パス独立判定** を行う。
     - **Pass 1 (`pass-1-ab`)**: 各層内で 5:5（全体 100:100）にランダム配置した A/B ペアを評価。
     - **Pass 2 (`pass-2-ba`)**: Pass 1 の A と B を全ペア入れ替えたペアを、Pass 1 の結果を見せない独立セッションで評価。
   - 必要に応じて、反転矛盾ペアのみ（または全ペア）に対する第 3 パス（タイブレーク）を追加できる。

---

## 5. 標準判定プロンプト

各チャンク（20 ペア）の判定者には以下の標準プロンプトを与える。

```text
あなたは ARM64 バイナリの逆コンパイル結果を評価する経験豊富なリバースエンジニアです。
各ペア (pairId) には、同じ関数を別々の逆コンパイラで出力した C コード `codeA` と `codeB` が含まれています。
どちらのツールが生成したかを推測せず、リバースエンジニアが読んで理解しやすいかどうかのみを基準に、厳正かつ中立に判定してください。

【評価基準（優先順）】
1. 制御構造の明瞭さ: ループ・条件分岐が自然で、不要な goto や深いネスト・ステートマシン化がないか。
2. 型とキャストの簡潔さ: 適切な整数幅・符号・構造体/配列アクセスが使われ、過剰な型キャストや生ポインタ演算がないか。
3. 変数・スタック表現の自然さ: 一時変数やスタック変数が整理されており、レジスタ名リークや巨大な生バイト配列 (`stack_buf`) がないか。
4. ノイズ・ボイラープレートの少なさ: 不要な括弧、冗長展開、長大な関数前定義 (preamble) によって本体が埋もれていないか。
5. 意味の明瞭さ・完全性: 処理内容が正確に追え、欠落や不自然なフォールバックがないか。

【厳守事項】
- 出力末尾のコメントや特定記法からツール名を推測して採点しないこと。
- コード行数の短さだけで機械的に決めないこと（読みやすさ・正確さを優先）。
- 実質的に同等の可読性である場合は遠慮なく `"tie"` を選ぶこと。

【敗因カテゴリ（勝者でない側に該当するものを 1〜3 個選択、`tie` 時は空配列 `[]`）】
- `casts`: 過剰または不要な型キャスト、生ポインタオフセット演算
- `var_names`: レジスタ名リーク、冗長・不明瞭な変数名
- `structure`: 制御構造の崩れ（不自然なネスト、ループ/switch 復元失敗）
- `goto`: 不要な goto / ラベルの多用
- `length`: 冗長な展開や長大さによる可読性低下
- `types`: 型の誤推論・欠落（符号誤り、スタック配列化、構造体/配列未復元）
- `preamble`: 関数前の過剰な typedef / #define / extern 定義によるノイズ
- `semantics`: 意味の欠落、partial/fallback 出力、定数展開不備
- `other`: 上記以外の可読性要因（括弧ノイズ、整形不良など）

【出力形式（1 行 1 JSON の JSONL のみ出力、余計な前置き禁止）】
{"pairId":"P001","passId":"pass-1-ab","judgeId":"<model-id>","winner":"A|B|tie","reasons":["casts"],"confidence":"high|medium|low","note":"簡潔な理由"}
```

---

## 6. ゆれの扱い・集計ルール・統計的解釈

`tools/validation/ida-supremacy/blind200-aggregate.mjs` が以下を自動算出する。

1. **反転矛盾（Flip）と多数決の扱い**:
   - 各判定の `"A"` / `"B"` / `"tie"` は `passId` に対応する解答キーで `"hex"` / `"ida"` / `"tie"` に逆変換する。
   - **2 パス（AB + BA）の既定ルール（保守的裁定）**:
     - `hex + hex → hex`、`ida + ida → ida`、`tie + tie → tie`
     - `hex + ida`（**反転矛盾 = 位置バイアス等のゆれ**）→ 保守的に **`tie`** と裁定し、`flipCount` に計上する。
     - `hex + tie` / `ida + tie` → 既定では保守的に **`tie`** と裁定する（`--soft-majority` 指定時のみ決定的票を採用）。
   - **3 パス以上（奇数回）**: 過半数（例: 3 票中 2 票）で確定。三つ巴は `tie`。
2. **位置バイアスと一致度指標**:
   - **位置バイアス z-score**: 逆変換前の生選択 `pickA` vs `pickB` の偏りから `z = (pickA - 0.5*(pickA+pickB)) / sqrt(0.25*(pickA+pickB))` を算出し、`|z| >= 1.96`（`p < 0.05`）で警告フラグを立てる。
   - **Cohen's κ / Fleiss' κ**: 偶然の一致を除いたパス間・判定者間の一致度を報告する。
3. **信頼区間とラウンド間比較（McNemar 検定）**:
   - **Wilson 95% 信頼区間**: `N = 200` のとき 60.0% の 95% CI は `[53.1%, 66.5%]`（半幅約 ±6.8pt）。単発の ±3〜5pt 差は標本誤差範囲内であるため、必ず 95% CI を併記する。
   - **McNemar 検定（ラウンド間比較）**: 前回ラウンドと今回ラウンドで同じ 200 ペアの勝敗（`win_or_tie = 1`, `ida_win = 0`）を突き合わせ、状態が変化したペア数 `b`（前回 1 → 今回 0）と `c`（前回 0 → 今回 1）から連続性補正付き McNemar 統計量 `χ² = (|b - c| - 1)² / (b + c)` を用いて改善の有意性を判定する。

---

## 7. Run `46660093553` 再現実行手順

### Step 1: ベースライン shard の取得（またはローカル再生成）

GitHub Actions の Run `46660093553` アーティファクト（保持期間内）を取得する場合:

```bash
export PATH="/home/spark/local-toolchain/usr/bin:$PATH"
gh run download 46660093553 \
  -R rhgrive3/hex-ida \
  -p 'codefuse-shard-*' \
  -D /tmp/blind200-run-46660093553/shards
```

アーティファクトの保持期限切れ等で取得できない場合は、対象コミット（例: `1924834`）をチェックアウトした状態でローカル実行により 160 ケースの Hex 出力 JSON を再生成する:

```bash
node tools/validation/public-benchmark/run.mjs \
  --manifest benchmarks/public/codefuse-arm64/manifest.json \
  --output /tmp/blind200-run-46660093553/cases \
  --timeout-ms 120000
```

### Step 2: 固定マニフェスト確認・ブラインドペア生成（Pass 1 / Pass 2）

```bash
# （初回のみ固定マニフェストを生成する場合。通常は既存 blind200-manifest.json をそのまま使用）
# node tools/validation/ida-supremacy/generate-blind200-manifest.mjs \
#   --shards-root /tmp/blind200-run-46660093553/shards \
#   --out tools/validation/ida-supremacy/blind200-manifest.json

node tools/validation/ida-supremacy/prepare-blind200.mjs \
  --manifest tools/validation/ida-supremacy/blind200-manifest.json \
  --shards-root /tmp/blind200-run-46660093553/shards \
  --out-dir /tmp/blind200-run-46660093553/prepared \
  --seed blind200-r1-46660093553
```

（ローカル再生成時は `--shards-root` の代わりに `--cases-dir /tmp/blind200-run-46660093553/cases` を指定する。）

### Step 3: 独立チャンク判定（20 ペア × 10 チャンク × 2 パス）

`/tmp/blind200-run-46660093553/prepared/blind-pairs-pass-1-ab.json` と `blind-pairs-pass-2-ba.json` を 20 ペア単位に分割し、第 5 節の標準プロンプトで各チャンクを独立実行して `pass1.jsonl` / `pass2.jsonl` を得る。判定完了まで `answer-key-*.json` は一切参照しない。

### Step 4: 集計とレポート出力

```bash
node tools/validation/ida-supremacy/blind200-aggregate.mjs \
  --key /tmp/blind200-run-46660093553/prepared/answer-key-pass-1-ab.json \
  --key /tmp/blind200-run-46660093553/prepared/answer-key-pass-2-ba.json \
  --judgments /tmp/blind200-run-46660093553/pass1.jsonl \
  --judgments /tmp/blind200-run-46660093553/pass2.jsonl \
  --manifest tools/validation/ida-supremacy/blind200-manifest.json \
  --json-out /tmp/blind200-run-46660093553/summary.json \
  --md-out reports/ida-supremacy/blind200-run-46660093553.md \
  --title "Blind 200 Readability Report — Run 46660093553 (main 1924834)" \
  --strict
```
