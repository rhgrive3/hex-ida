# Hex-IDA 現在の開発進捗・到達ステータス（2026-11-29）

本ドキュメントは、過去のフェーズ別作業ログではなく、**2026-11-29 時点の `main` / 最新コードベースにおける稼働状態と到達点**のみを記録します。能力の正確な機械可読定義は `js/platform/capability-maturity.js` および [`docs/SUPPORT_MATRIX.md`](docs/SUPPORT_MATRIX.md) を参照してください。

## 1. 統合 C++20/WASM エンジン (`wasm/hex_engine.wasm`)

- **成果物**: `wasm/hex_engine.wasm`（1,247,993 bytes）および Base64 埋め込みラッパー `js/core/hex-engine-wasm.js`
- **ビルド構成**: Freestanding C++20（64 ユニット [本体 61 + デマングラ 3]・221 エクスポート [1 memory + 220 functions]・0 外部インポート・初期線形メモリ 9.0625 MiB [145 pages]・Emscripten 不使用）
- **ABI バージョン**: `0x00010000`（[`ABI.md`](ABI.md)）
- **ロールバック**: `HEX_ENGINE=js` / `globalThis.HEX_ENGINE = 'js'` / `{ _engine: 'js' }` で即時 JS フォールバック可能（[`ROLLBACK.md`](ROLLBACK.md)）

## 2. アーキテクチャ・フォーマット・マネージド対応状況

| 領域 | 実装済み範囲 | 備考 |
|---|---|---|
| ネイティブアーキテクチャ | `arm64`, `arm64e`, `x86_64`, `riscv64`（RV64IMC/LP64） | いずれも実装深度 A6、累積成熟度 A1（全 ISA 網羅の Exact MachineEffects 未完のため保守的評価） |
| ネイティブフォーマット | Mach-O（Fat/Thin/`MH_OBJECT`/Chained Fixups）, ELF, PE/PE32+, Raw | 累積成熟度 F2、実装深度 Mach-O F5 / ELF F4 / PE F4 |
| マネージド / VM | `wasm`, `dex`, `cil`, `jvm` | 累積成熟度・実装深度とも M5（M6 ランタイムデバッグは未接続） |

## 3. 主要機能・最新到達点

- **iOS / Apple & Beyond-IDA 機能群**:
  - **ARM64e PAC & `LDUR`/`STUR` 対応**: PAC 命令デコード・エミュレーション・ObjC エミッタ対応。
  - **ObjC / Swift 5 & C++ RTTI 解析**: `objc_msgSend$` 解決、ObjC / Swift ARC 畳み込みパス（`js/decompiler/apple-arc-swift-pass.js`）、`__objc_classlist` / Swift 5 メタデータスキャン、stripped C++ RTTI リゾルバ・仮想クラスツリー・意味命名・クラス所有者ランキング（#9764）、stripped ObjC メソッドおよび非仮想 C++ ctor/dtor 復元（#9768）、決定的 `__FILE__` モジュール分類・Security ロール分類（#9779）。
  - **4-ABI ネイティブ WASM デマングラ**: LLVM Itanium C++ / Rust、Apple Swift 5、LLVM Microsoft MSVC デマングラを `wasm/hex_engine.wasm` に統合。
  - **TIL & HEX-SIG**: Ghidra GDT（macOS / Win32 13,176 定義）および iOS フレームワーク TIL、Rizin sigdb / iOS ARM64・ARM64e Mach-O HEX-SIG（6,022 シグネチャ）を統合。
  - **バックグラウンド自動解析 & V6 Workbench 配線**: 段階的バックグラウンド自動解析・専用 Pinpoint Worker・初心者向けガイド群（#9751/#9754/#9756）、および `js/ui/v6-workbench-bridge.js` を通じた本番ブラウザ UI 配線（#9777/#9794）。
- **デコンパイラ & UX**:
  - **IDA-style Clean View & 行ごとの説明**: callee-saved 退避/復元畳み込み、連続重複 `semantic-v2` `__asm` 行の集約、安全な不要スタックスピル除去（`js/decompiler/clean-view.js`）に加え、IDA-style 表示（実文字列リテラル展開・ポインタ型推定・定数除算復元・`switch` 構造化・NZCV フラグ比較化・one-function view・32-bit ローカル変数）および行ごとの日本語/英語解説（#9783/#9784/#9787）。
  - **調査ワークフロー UX**: ライブラリ折りたたみ、HTML/Markdown 調査レポート出力、I/O テーブル、疑似C/フロー/アセンブリ間のビュー同期、入口パス探索、ミッションガイド（#9762）、および GraphView i18n・Omnibox 厳密ジャンプ・キャンセル可能なデコンパイル。
  - **レジリエンス & 永続化**: データ整合性バナー、IndexedDB ノート永続化・マルチタブ同期、一括シンボルリネーム、厳格 CSP、`MH_OBJECT` リロケーション対応（#9761/#9763/#9771）。
  - **高速化**: >1 MiB SHA-256 ストリーミング、ARM64 プログラムスキャン / vtable 参照スキャンの WASM 化と自動解析パイプライン高速化（#9791/#9795）、Userscript Worker 間での `hex_engine.wasm` 重複排除と非同期プレウォーム（#9792）。
- **MiniArm64Emu**:
  - 整数命令・ARM64e PAC に加え、**SIMD & FP（`LDR`/`STR` B/H/S/D/Q、`LDUR`/`STUR`、リテラルロード、NEON `EOR`）** をサポート。
- **AI・Userscript・認証**:
  - 承認ゲート付き AI ツール実行・Dev Supervisor（iPad Safari 単一タブ同一オリジン iframe 構成）。
  - Userscript ビルド（`npm run userscript:build`）と Discord 認証（Cloudflare Worker `worker-entry.js` + D1）。

## 4. 現行検証ゲート

- 統合フルゲート: `node scripts/run-quiet-command.mjs --label check -- npm run check`
- 能力真実性・事前検証: `NODE_OPTIONS=--experimental-global-webcrypto node --test tests/phase6/foundation/capability-truth.test.mjs tests/phase9/foundation/preflight.test.mjs`
- C++/WASM 差分・パリティ: `npm run performance:test`
- 配線・レジリエンス・RTTI・Wave/Full-Review ゲート: `npm run wiring:test` / `npm run resilience:test` / `npm run rtti:test` / `npm run wave1:test`〜`npm run wave5:test` / `npm run full-review:test`
- Userscript / 認証: `npm run userscript:test` / `npm run auth:test`
