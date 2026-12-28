# hex

[![License](https://img.shields.io/badge/license-Proprietary-red.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/platform-Web%20%2F%20iPad%20Safari%20%2F%20Chrome-blue.svg)]()
[![Engine](https://img.shields.io/badge/engine-C%2B%2B20%20WASM%20%2B%20JS-orange.svg)]()

**hex** は、ブラウザおよび iPad で動作するユニバーサルバイナリ解析・逆アセンブル・デコンパイルプラットフォームです。Mach-O / ELF / PE / 生バイナリのマルチアーキテクチャ解析に加え、WebAssembly / DEX / CIL / JVM のマネージドバイトコード解析、ネイティブ級の高速 C++20/WASM エンジン（`wasm/hex_engine.wasm`）、AI 支援解析、ChatGPT Userscript 連携を備えています。

バイナリ解析の本体はすべて端末内（ブラウザ Web Worker + WebAssembly）でローカル完結し、ユーザーが明示的に承認しない限りバイナリデータが外部送信されることはありません。

## まず使うには

- **ブラウザで解析**: [クイックスタート](#クイックスタート)。疑似Cは ARM64 に対応し、x86_64 はリンク済みの 64 ビット ELF / PE で試験対応しています。x86_64 では関数範囲を確認でき、32 KiB 以内でエンジンが処理できる関数が対象です。よく使う命令には日英の説明が付きます。
- **ローカルの MCP クライアントから解析**: [MCP の起動と使い方](docs/LOCAL_MCP.md)。Mach-O / ELF / PE を開けますが、疑似C出力は ARM64 が対象です。

以下の `A1` / `A6`（CPU）や `F2`（ファイル形式）は[サポート段階](docs/SUPPORT_MATRIX.md)です。特に **実装到達 `A6` は検証対象のエンジン経路で疑似C出力まで到達したこと**を表し、ブラウザや MCP のすべての操作で利用できる意味ではありません。

## 主な特徴

- **マルチアーキテクチャ & マルチフォーマット対応（実装到達段階と累積証明成熟度の区別）**
  - 本プロジェクトでは [`docs/SUPPORT_MATRIX.md`](docs/SUPPORT_MATRIX.md)（`js/platform/capability-maturity.js` の機械可読プロファイルから投影）に従い、機能が存在する最遠段階（`implementedLevel`）と、前提段階をすべて満たした累積証明成熟度（`level` / `fullySatisfiedLevel`）を厳密に区別しています。
  - **ネイティブアーキテクチャ（累積証明: `A1` / 実装到達: `A6`）**:
    - `arm64`（AArch64）— **Preview**: Semantic IR / SSA / データフロー / デコンパイル（`A6`）まで稼働。全 ISA 厳密 `MachineEffects`（`A2`）は測定サブセット証明のため `Partial`、累積成熟度は `A1`。
    - `arm64e`（PAC 対応）— **Preview**: PAC デコード・`LDUR`/`STUR`・ObjC/Swift 5 メタデータ・`MiniArm64Emu` PAC 対応まで実装（`A6`）。PAC データ意味論および全 ISA `A2` は `Partial`、累積成熟度は `A1`。
    - `x86_64`（SysV / Win64）— **Experimental**: 144 タプル必須コーパスで `A6` まで実装済みだが、全 ISA 厳密性（`A2`）と独立型・手続き間証明（`A5`）は `Partial`、`A7` は `Unsupported`、累積成熟度は `A1`。
    - `riscv64`（RV64IMC / LP64 プロファイル）— **Experimental**: 264 必須 ELF タプルで `A6` まで実装済みだが、`A`/`F`/`D`/`Q`/`V`/`Zicsr` 拡張・特権命令・`riscv32` は `Unsupported`、`A2`/`A5` は `Partial`、`A7` は `Unsupported`、累積成熟度は `A1`。
  - **ネイティブバイナリ形式（累積証明: `F2` / 実装到達: `F4`–`F5`）**:
    - Mach-O（Fat / Thin / `MH_OBJECT` / Chained Fixups）— **Preview**（累積 `F2` / 実装到達 `F5`：`F3`–`F5` は `Partial`、検証済み再構築 `F6` は `Unsupported`）
    - ELF（32/64-bit）・PE / PE32+ — **Preview**（累積 `F2` / 実装到達 `F4`：`F3`–`F4` は `Partial`、`F5`–`F6` は `Unsupported`）
    - 生バイナリ（Raw）— ベースアドレス／アーキテクチャ指定ロードに対応
  - **マネージド / VM フロントエンド（累積証明: `M5` / 実装到達: `M5`）**:
    - WebAssembly (`wasm`)、Android Dalvik (`dex`)、.NET (`cil`)、Java (`jvm`) — **Stable (`M0`–`M5`)**: 静的解析・`VMEffects`・CFG/SSA・型解析・デコンパイルまで累積証明済み。ライブ実行／デバッグ（`M6`）は `Unsupported`。
  - **拡張機能群（`knowledgePackages` / `capabilityRules` / `collaboration` / `patterns` / `rebuild`）**:
    - **Experimental (`Partial`)**: 提案専用・ローカル正本・`R0-shadow-only` 等の制約下で提供（証拠ゲート昇格条件は `js/platform/stage2-capability-maturity.js` および [`docs/SUPPORT_MATRIX.md`](docs/SUPPORT_MATRIX.md) を参照）。
- **統合 C++20/WASM エンジン (`wasm/hex_engine.wasm`)**
  - Emscripten 不使用の Freestanding C++20 エンジン（0 外部インポート・`bulk-memory` 対応・最大 `80 MiB` / `1280` ページ。現在のサイズ・gzip サイズ・エクスポート数は自動生成の [`docs/generated/FACTS.md`](docs/generated/FACTS.md) を参照）。
  - Identity ハッシュ、CFG / ループ解析、バイナリ画像ストア、文字列・バイト検索、SHA-256（>1 MiB ストリーミング対応）、ARM64 / x86_64 / RISC-V64 デコード、Resident IR・SSA・最適化・ARM64 SSA-IR C コード生成（reexec 656/656 検証済、`npm run benchmark:reexec:test`）、暗号・エントロピー解析、Callgraph / 行動分類、難読化解除（CFF Unflatten / MBA Simplifier）までを単一 WASM で高速実行。
  - 重いバイナリ走査・デコード・解析・デコンパイルは `wasm/hex_engine.wasm` をプライマリ実行エンジン（WASM-first）として実行しつつ、未対応パスやロールバック時（`HEX_ENGINE=js` 等）には `js/core/hex-engine-bridge.js` 内でテレメトリ記録付きの JS フォールバック経路へ退避するハイブリッド構成を採っています。
  - **2026-12-01 社内参考計測値（非公開・ローカル検証バイナリによる参考値）**（[`reports/ida-supremacy-nondecompile/round-6.md`](reports/ida-supremacy-nondecompile/round-6.md) / ハーネス [`scripts/benchmark-final-e2e.mjs`](scripts/benchmark-final-e2e.mjs)）: stripped iOS ObjC (`arm64`/`arm64e`) メソッド名 `99.5%` (`420/422`, wrg `0`)、stripped static glibc 関数境界 `0.995 / 1.000`、callgraph `0.997–1.000 / 1.000`、大規模バイナリ（`libarrow` 57MB `30.0–33.7s` / `libllvmlite` 132MB `45.6–53.8s` / `swift-frontend` 170MB `36.3–48.3s`、いずれも `≤ 2.62 GB` RSS・crash/timeout `0`）、`10 MB` `.so` (`zstd`) `1.9–2.2s` セットアップ。※これらは開発環境上のローカル検証バイナリに対する参考計測値であり、第三者が公開データセットのみで同一数値を再現できる公的ベンチマークではありません。
- **iOS / Apple 高度なメタデータ・型ライブラリ・シグネチャ認識**
  - **ARM64e PAC & Objective-C / Swift 5**: PAC 命令・`LDUR`/`STUR` 認識、`objc_msgSend$` スタブ解決、ObjC / Swift ARC 畳み込みパス（`js/decompiler/apple-arc-swift-pass.js`）、`__objc_classlist`・Swift 5 メタデータスキャン、stripped ObjC メソッド・非仮想 C++ ctor/dtor・文字列参照復元。
  - **4-ABI ネイティブ WASM デマングラ**: LLVM Itanium C++ / Rust、Apple Swift 5、LLVM Microsoft MSVC デマングラを `wasm/hex_engine.wasm` に統合。
  - **TIL (Type Information Library) & HEX-SIG**: Ghidra GDT（macOS / Win32 13,176 定義等）および iOS フレームワーク TIL、`HSIG1` パック（`js/analysis/signature/packs/manifest.json`: `glibc-arm64` 2,242 件 + `glibc-arm64-part2` 1,996 件 = 計 4,238 シグネチャ、および `glibc-arm64-struct.json.gz`）と Rizin sigdb / iOS Mach-O HEX-SIG による高速なライブラリ関数・型・セレクタ解決。
  - **Entitlements 抽出**（「ファイル情報」→「Entitlements 抽出」）— 選択した Mach-O スライスのコード署名から XML・DER の権限宣言を個別に読み取り、JSON としてコピーできます。署名の有効性や実際の権限は検証しません。画面からの読み取り上限は署名 16 MiB、各権限データ 1 MiB です。
  - **Unreal メタデータ復元**（「ファイル情報」）— 登録名やスクリプトパスを検索し、本体を特定できた関数は一覧と逆アセンブルに名前を反映します。「本体」から実装に移動できます。
  - **Cocos2d-x の検出とクラス推定**（「ファイル情報」）— バージョンの根拠と継承関係を表示します。役割で検索して仮想関数の参照先に移動できます。
  - **[フィールド・型レイアウト](docs/ENGINE_METADATA.md)** — Unity、Unreal、Cocos2d-x の各画面で宣言やネイティブの配置を確認できます。PE では対応する PDB も読み込めます。
  - **Unity (IL2CPP) / Go / Rust / Stripped C++ RTTI & Virtual Tree**: `global-metadata.dat` 復元、stripped C++ RTTI リゾルバ・vtable 抽出・Virtual Class Tree（`__FILE__` モジュール分類 & `Roles/Security` 分類）、Go / Rust メタデータプロバイダ。
- **洗練されたデコンパイラ & 対話型 UX**
  - **Clean View & IDA-Style View**: `js/decompiler/clean-view.js`（callee-saved 退避/復元畳み込み、連続重複 `semantic-v2` `__asm` 集約、不要スタックスピル除去）と `js/decompiler/ida-style.js`（ポインタ型復元・定数除算復元・call arity・switch 化・NZCV フラグ比較化・one-function view・32-bit ローカル変数）、`js/decompiler/line-notes.js`（日英の行単位自然言語注釈）、`js/decompiler/string-literals.js`（rodata からの実文字列リテラル復元）を統合。
  - **V6 バックグラウンド自動解析 & UX スイート**: 専用 Pinpoint Worker を含む V6 バックグラウンド自動解析パイプライン（社内参考計測で総時間 7.28x / `autoAnalyze` 8.15x 高速化）と、ライブラリ折りたたみ・調査レポート・I/O テーブル・ビュー同期・エントリーパス・ミッションガイドを備えた初心者〜実戦向け UX。
  - **GraphView (CFG / Callgraph) i18n & Omnibox**: SVG ベースのインタラクティブな制御フローグラフ・コールグラフ（日英ローカライズ対応）、厳密アドレスジャンプ・シンボル検索を備えた Omnibox、キャンセル可能なデコンパイル実行。
  - **目的指向解析 (Pinpoint / Goal-Oriented Analysis)**: 証拠ベースのスコアリングにより、関心領域（数値計算・課金・通信・暗号など）の関数やフィールド候補を根拠付きで特定。
- **ARM64 エミュレータ (`MiniArm64Emu` & ブラウザ内エミュレータ)**
  - `MiniArm64Emu`（JS / C++ WASM 両対応）により、整数命令に加え **SIMD & FP（`LDR`/`STR` B/H/S/D/Q、`LDUR`/`STUR`、リテラルロード、NEON `EOR`）** や ARM64e PAC 命令を含む高速部分エミュレーション・不透明述語評価・間接分岐解決を実行。
  - 対話型ステップ実行・ブレークポイント・レジスタ/メモリ監視・バイナリパッチ出力も内蔵。
- **データ永続化・Resilience & AI / Userscript / Worker 実行環境**
  - `js/platform/notes-idb.js` による IndexedDB 永続化・マルチタブ同期・バッチシンボルリネーム・CSP 強化を実装。
  - 承認ゲート付き（Evidence-backed proposal → 承認トークン → `CapabilityExecutor`）の AI アナリスト統合（`js/ai/`）。
  - ChatGPT Web 連携・iPad Safari 単一タブ同一オリジン iframe 構成・Worker 間の `hex_engine.wasm` 単一埋め込み重複排除＆非同期プリウォームに対応した Userscript（`userscript/hex.user.template.js`）と Cloudflare Worker（`worker-entry.js`）。

## クイックスタート

### 動作要件
- モダンブラウザ（Safari / iPadOS Safari, Chrome, Firefox, Edge）
- 開発・テスト実行には **Node.js 22 LTS**（`.nvmrc` / `package.json` の `engines` 準拠、ESM 対応）が必要

### ローカルでの起動

本アプリはビルド不要の静的 Web アプリケーション（HTML / CSS / ESM JS / WebAssembly）です。Web Worker と WASM の制約上、ローカル HTTP サーバー経由で開きます。

```sh
git clone https://github.com/rhgrive3/hex-ida.git
cd hex-ida

# 簡易 HTTP サーバーの起動
npx serve .
# または
python3 -m http.server 8080
```

ブラウザで `http://localhost:8080` を開くと利用できます。サンプルバイナリ生成機能により、手元にバイナリがなくてもすぐに解析を試せます。

## ディレクトリ構成

```text
.
├── index.html                  # Web アプリケーションエントリーポイント
├── worker.js / worker-entry.js # Cloudflare Worker（AI/推論ハンドラ / エントリーポイント）
├── capstone.js / capstone.wasm # Capstone 5 WebAssembly ビルド
├── css/                        # スタイルシート（テーマ・レスポンシブ・iPad 最適化）
├── cpp/
│   ├── include/                # Freestanding C++20 共通ヘッダ・ABI 定義 (`hex_abi.hpp` 等)
│   ├── src/                    # 統合 WASM エンジン実装 (core/binary/cfg/targets/semantics/decompiler/analysis/recovery)
│   └── tests/                  # ネイティブ ASan/UBSan テストスイート
├── wasm/
│   └── hex_engine.wasm         # 統合 C++20/WASM エンジン成果物
├── js/
│   ├── app.js / backend.js / worker.js # アプリ初期化・Worker ブリッジ・ブラウザ解析 Web Worker
│   ├── core/                   # Identity・予算・証拠・`hex-engine-bridge.js`・`hex-engine-wasm.js`
│   ├── binary/                 # Mach-O / ELF / PE / Fat ローダ・文字列・マッピング
│   ├── targets/                # アーキテクチャ (ARM64/x86_64/RISC-V64)・ABI・プラットフォーム定義
│   ├── semantics/              # MachineEffects・Semantic IR・CFG・SSA・MemorySSA
│   ├── decompiler/             # デコンパイラパイプライン・Clean View / IDA-style View・行注釈・文字列リテラル復元・ARC/Swift パス・検証
│   ├── analysis/               # 型復元・TIL・HEX-SIG・デマングラ・RTTI/VirtualTree・エイリアス・Pinpoint・スライシング
│   ├── managed/                # マネージドフロントエンド (wasm / dex / cil / jvm)
│   ├── symbolic/               # シンボリック実行・e-graph・ソルバ抽象化・テイント解析
│   ├── runtime/ / trace/       # ランタイムプロバイダ・証拠融合・トレース
│   ├── ai/ / agent/            # AI アナリスト・承認ゲート付きツール実行・セッション管理
│   ├── auth/                   # Discord 認証・サーバー検証
│   ├── platform/               # 能力成熟度 (`capability-maturity.js`)・IndexedDB 永続化 (`notes-idb.js`)・プラグイン API・キャッシュ
│   ├── project/ / collaboration/ # `.hexproj` 永続化・ChangeLog
│   ├── ui/                     # ルータ・パネル・GraphView・Omnibox・V6 Workbench ブリッジ
│   └── userscript/             # Userscript ホスト・ChatGPT ブリッジ
├── userscript/                 # Userscript テンプレートとリリースバージョン定義
├── scripts/                    # WASM ビルド・Userscript ビルド・TIL/SIG ハブ生成・ベンチマーク
├── tests/                      # 単体・統合・フェーズ別・ブラウザ・パフォーマンス・回帰テスト
├── tools/                      # 検証ツール・不変条件ゲート・ベンチマークハーネス
└── docs/                       # 技術仕様・アーキテクチャ・サポートマトリクス・ガードレール
```

## 開発・ビルド・テストコマンド

広範なテスト実行時は、出力を簡潔に保つため `scripts/run-quiet-command.mjs` の併用を推奨します。

```sh
# 統合フルゲート（リント・不変条件・境界・全フェーズ・回帰・ベースライン）
npm run check
# 低トークン出力ラッパー経由
node scripts/run-quiet-command.mjs --label check -- npm run check

# 並列チェック / 単一チェック実行
npm run check:parallel
npm run check:one

# 主要ドメイン別テスト
npm run lint                    # 静的構文・整合性チェック
npm test                        # コア・回帰テストチェーン
npm run binary:test             # Mach-O / ELF / PE / Fat ローダテスト
npm run semantic-v2:test        # Semantic IR v2 テスト
npm run decompiler:test         # デコンパイラテスト
npm run platform:test           # プラットフォーム・プラグイン・キャッシュテスト
npm run metadata:test           # Apple (ObjC/Swift) / Go / Rust メタデータテスト
npm run rtti:test               # Stripped C++ RTTI・Virtual Tree テスト
npm run resilience:test         # IndexedDB 永続化・マルチタブ同期・バッチリネーム・CSP テスト
npm run wiring:test             # プロダクション UI・RTTI・DWARF・横断配線テスト
npm run ai:test                 # AI 統合・境界・Dev Agent テスト
npm run userscript:test         # Userscript ビルド＆プロトコルテスト
npm run performance:test        # パフォーマンス・WASM ゲート
npm run benchmark:reexec:test   # WASM デコンパイラ再実行ハーネス & 実コーパス Gate E テスト
npm run auth:test               # 認証・Userscript 公開検証

# 能力真実性・フェーズ検証の例
NODE_OPTIONS=--experimental-global-webcrypto node --test \
  tests/phase6/foundation/capability-truth.test.mjs \
  tests/phase9/foundation/preflight.test.mjs

# 成果物ビルド
node scripts/build-wasm.mjs     # wasm/hex_engine.wasm および js/core/hex-engine-wasm.js の再ビルド
npm run userscript:build        # Userscript ローダおよび保護ランタイムのビルド
npm run hubs:build              # TIL ハブおよび Rizin HEX-SIG DB のビルド
```

## ドキュメント案内

- [`docs/README.md`](docs/README.md) — `docs/` 全体の目次・ガイド一覧
- [`docs/LOCAL_MCP.md`](docs/LOCAL_MCP.md) — ローカル MCP の起動・ツール・アドレス指定
- [`docs/HEX_MASTER_ARCHITECTURE.md`](docs/HEX_MASTER_ARCHITECTURE.md) — マスターアーキテクチャ仕様と不変条件
- [`docs/SUPPORT_MATRIX.md`](docs/SUPPORT_MATRIX.md) — アーキテクチャ / フォーマット / マネージド言語の能力サポートマトリクス
- [`ABI.md`](ABI.md) — 統合 C++20/WASM エンジン C ABI 仕様
- [`docs/ENGINEERING_PROCESS_GUARDRAILS.md`](docs/ENGINEERING_PROCESS_GUARDRAILS.md) — 開発プロセスガードレール

## 起動モードと機密モード

- **ソース直起動（開発ルート）**: ビルド前の静的サーバー起動では、未生成の任意ハブ（`dist/til-hub` / `dist/hexsig-hub`）へのアクセスを既定で無効化しています。配布ビルドの検証は `dist/` 生成後に行ってください。
- **機密モード（一時解析）**: URL に `?ephemeral=1` を付ける（または `localStorage.setItem('hex:no-local-save', '1')`）と、再開用のファイル本体 Blob 保存（IndexedDB）および任意ハブ取得を無効化できます。

## ライセンス

本プロジェクトはプロプライエタリ・ソフトウェアです（All Rights Reserved）。利用・改変・再配布には権利者の書面による許諾が必要です。詳細は [LICENSE](LICENSE) を参照してください。同梱または利用するサードパーティ資産（Capstone、LLVM Demangle、Swift Demangle、Ghidra GDT、Rizin sigdb、BinExport2 等）のライセンスは各コンポーネントの配布条件に準拠します。
