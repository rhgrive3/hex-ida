# Hex-IDA 現在の開発進捗・到達ステータス（2026-12-01）

本ドキュメントは、過去のフェーズ別作業ログではなく、**2026-12-01 時点の最新コードベースにおける稼働状態と到達点**のみを記録します。能力の正確な機械可読定義は `js/platform/capability-maturity.js` および [`docs/SUPPORT_MATRIX.md`](docs/SUPPORT_MATRIX.md) を参照してください。

## 1. 統合 C++20/WASM エンジン (`wasm/hex_engine.wasm`)

- **成果物**: `wasm/hex_engine.wasm`（3,061,192 bytes / 2.92 MiB、gzip-9 1,114,617 bytes（約 1,088 KiB）。main @ 9714513 で 2026-12-05 に計測。wasm の最後の再ビルドは #9988 `089e621`。計測方法: Node 22 で `fs.readFileSync` の長さ、`zlib.gzipSync(buf, { level: 9 })` の長さ、`WebAssembly.Module.exports/imports`、memory セクション（id 5）の limits を直接読む。`docs/generated/facts.json` の値と一致）および Base64 埋め込みラッパー `js/core/hex-engine-wasm.js`
- **ビルド構成**: Freestanding C++20（翻訳単位の一覧は `scripts/build-wasm.mjs`・304 エクスポート [1 memory + 303 functions]・0 外部インポート・初期線形メモリ 10.44 MiB [167 pages]、最大 64 MiB [1024 pages]・Emscripten 不使用）
- **ABI バージョン**: `0x00010000`（[`ABI.md`](ABI.md)）
- **実行方針**: C++20/WASM エンジン（`wasm/hex_engine.wasm`）を唯一のプライマリ実行エンジン（WASM-first）とし、JS フォールバックおよび 0-diff パリティ制約を持たない

## 2. アーキテクチャ・フォーマット・マネージド対応状況

| 領域 | 実装済み範囲 | 備考 |
|---|---|---|
| ネイティブアーキテクチャ | `arm64`, `arm64e`, `x86_64`, `riscv64`（RV64IMC/LP64） | いずれも実装深度 A6、累積成熟度 A1（全 ISA 網羅の Exact MachineEffects 未完のため保守的評価） |
| ネイティブフォーマット | Mach-O（Fat/Thin/`MH_OBJECT`/Chained Fixups）, ELF, PE/PE32+, Raw | 累積成熟度 F2、実装深度 Mach-O F5 / ELF F4 / PE F4 |
| マネージド / VM | `wasm`, `dex`, `cil`, `jvm` | 累積成熟度・実装深度とも M5（M6 ランタイムデバッグは未接続） |

## 3. 主要機能・最新到達点

- **ARM64 非デコンパイル・大規模バイナリ到達点（2026-12-01 / `reports/ida-supremacy-nondecompile/round-6.md`）**:
  - **stripped iOS ObjC (`arm64` / `arm64e`)**: メソッド名復元 `99.5%`（`420/422`, wrg `0`、2 連続検証 PASS）
  - **stripped static glibc 関数境界**: recall `0.995` / precision `1.000`（2 連続検証 PASS）
  - **呼び出し関係 (callgraph)**: 全 fixture で recall `0.997–1.000` / precision `1.000`（2 連続検証 PASS）
  - **大規模バイナリ（全 PASS: ≤ 120s / ≤ 6 GB RSS / 200 関数デコンパイル crash 0・timeout 0）**: `libarrow` (57 MB: open `30.0–33.7s`, RSS `1.72–1.76 GB`, p95 `117–189ms`)、`libllvmlite` (132 MB: open `45.6–53.8s`, RSS `2.05–2.25 GB`, p95 `255–397ms`)、`swift-frontend` (170 MB: open `36.3–48.3s`, RSS `2.58–2.62 GB`, p95 `92–113ms`)
  - **10 MB `.so` (`zstd`)**: セットアップ `1.9s` (`1905ms` Run 6-A / `2231ms` Run 6-B)、p50 `19–22ms`、p95 `161–191ms`、RSS `738–766 MiB`
  - **初期セクション選択 & UI**: `zstd` `.text` (`787/790`), `small` `.text` (`72/75`), `objc` `__objc_stubs` (`422/843`); `objc` UI ジャンプ p95 `85–92ms`, 検索 `28–72ms`, リネーム `23–55ms`, error `0`
- **iOS / Apple & Beyond-IDA 機能群**:
  - **ARM64e PAC & `LDUR`/`STUR` 対応**: PAC 命令デコード・エミュレーション・ObjC エミッタ対応。
  - **ObjC / Swift 5 & C++ RTTI 解析**: `objc_msgSend$` 解決、ObjC / Swift ARC 畳み込みパス（`js/decompiler/apple-arc-swift-pass.js`）、`__objc_classlist` / Swift 5 メタデータスキャン、stripped C++ RTTI リゾルバ・仮想クラスツリー・意味命名・クラス所有者ランキング、stripped ObjC メソッドおよび非仮想 C++ ctor/dtor 復元、決定的 `__FILE__` モジュール分類・Security ロール分類。
  - **4-ABI ネイティブ WASM デマングラ**: LLVM Itanium C++ / Rust、Apple Swift 5、LLVM Microsoft MSVC デマングラを `wasm/hex_engine.wasm` に統合。
  - **TIL & HEX-SIG**: Ghidra GDT（macOS / Win32 13,176 定義）および iOS フレームワーク TIL、`HSIG1` パック（`js/analysis/signature/packs/manifest.json`: `glibc-arm64` 2,104 件 + `glibc-arm64-part2` 284 件 = 計 2,388 シグネチャ、および `glibc-arm64-struct.json.gz`）と Rizin sigdb / iOS Mach-O HEX-SIG ツール群を統合。
  - **バックグラウンド自動解析 & V6 Workbench 配線**: 段階的バックグラウンド自動解析・専用 Pinpoint Worker・初心者向けガイド群、および `js/ui/v6-workbench-bridge.js` を通じた本番ブラウザ UI 配線。
- **デコンパイラ & UX**:
  - **IDA-style Clean View & 行ごとの説明**: callee-saved 退避/復元畳み込み、連続重複 `semantic-v2` `__asm` 行の集約、安全な不要スタックスピル除去（`js/decompiler/clean-view.js`）に加え、IDA-style 表示（実文字列リテラル展開・ポインタ型推定・定数除算復元・`switch` 構造化・NZCV フラグ比較化・one-function view・32-bit ローカル変数）および行ごとの日本語/英語解説。
  - **調査ワークフロー UX**: ライブラリ折りたたみ、HTML/Markdown 調査レポート出力、I/O テーブル、疑似C/フロー/アセンブリ間のビュー同期、入口パス探索、ミッションガイド、および GraphView i18n・Omnibox 厳密ジャンプ・キャンセル可能なデコンパイル。
  - **レジリエンス & 永続化**: データ整合性バナー、IndexedDB ノート永続化・マルチタブ同期、一括シンボルリネーム、厳格 CSP、`MH_OBJECT` リロケーション対応。
  - **高速化**: >1 MiB SHA-256 ストリーミング、ARM64 プログラムスキャン / vtable 参照スキャンの WASM 化と自動解析パイプライン高速化、Userscript Worker 間での `hex_engine.wasm` 重複排除と非同期プレウォーム。
- **MiniArm64Emu**:
  - 整数命令・ARM64e PAC に加え、**SIMD & FP（`LDR`/`STR` B/H/S/D/Q、`LDUR`/`STUR`、リテラルロード、NEON `EOR`）** をサポート。
- **AI・Userscript・認証**:
  - 承認ゲート付き AI ツール実行・Dev Supervisor（iPad Safari 単一タブ同一オリジン iframe 構成）。
  - Userscript ビルド（`npm run userscript:build`）と Discord 認証（Cloudflare Worker `worker-entry.js` + D1）。

## 4. 現行検証ゲート

- 統合フルゲート: `node scripts/run-quiet-command.mjs --label check -- npm run check`
- 能力真実性・事前検証: `NODE_OPTIONS=--experimental-global-webcrypto node --test tests/phase6/foundation/capability-truth.test.mjs tests/phase9/foundation/preflight.test.mjs`
- パフォーマンス・WASM ゲート: `npm run performance:test`
- モジュール境界・リント・フェーズ6: `npm run lint` / `npm run module-boundaries:test` / `npm run phase6:test`
- Userscript / 認証: `npm run userscript:test` / `npm run auth:test`
