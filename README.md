# Hex

[![License](https://img.shields.io/badge/license-Proprietary-red.svg)](LICENSE)

ブラウザで動くバイナリ解析ツールです。逆アセンブル、参照の追跡、疑似C の生成、パッチまでを端末内（Web Worker + WebAssembly）で行います。PC のブラウザと iPad の Safari で使えます。

ファイルの解析のためにバイナリを外部へ送ることはありません。AI アナリストや Jev での候補の再判定を使う場合は、解析内容の一部が外部のサービスへ送られます。

## 使い方

| 方法 | 手順 |
|---|---|
| ローカルで開く | 下記のとおり静的サーバーを起動する |
| ChatGPT 上で使う | [Userscript](https://ida.rhgrive.workers.dev/hex.user.js) を導入する（[説明](docs/chatgpt-userscript.md)） |
| MCP クライアントから使う | [ローカル MCP サーバー](docs/LOCAL_MCP.md) |

```sh
git clone https://github.com/rhgrive3/hex-ida.git
cd hex-ida
python3 -m http.server 8080   # または npx serve .
```

`http://localhost:8080` を開き、ファイルを選ぶかドロップします。手元にファイルがなければ「サンプルを開く」で試せます。ビルドは不要です。生バイナリを開くときは CPU を選びます。

## 対応形式

| 対象 | 内容 |
|---|---|
| ネイティブ形式 | Mach-O（Fat、`.o`、Chained Fixups を含む）、ELF、PE / PE32+、dyld shared cache、生バイナリ |
| バイトコード | WebAssembly、DEX、Java `.class`、.NET（CIL） |

| CPU | 画面の疑似C | 備考 |
|---|---|---|
| ARM64 / ARM64e | 対応 | ARM64e は PAC 命令を認識。PAC の意味解析は一部 |
| x86_64 | 試験対応 | リンク済みの 64bit ELF / PE。32 KiB 以内の関数 |
| RISC-V 64 | 保証なし | 解析エンジンは RV64IMC / LP64 を試験対応 |

wasm / DEX / `.class` はブラウザで開いて構造を調べられます。これらのバイトコード用デコンパイラは解析エンジン側の機能で、画面の疑似C には接続されていません。

段階ごとの正確な対応状況は[サポートマトリクス](docs/SUPPORT_MATRIX.md)にまとめています。疑似C は推定を含み、元のソースコードには一致しません。

## 機能

### 読む
- アセンブリと 16 進の表示、命令ごとの日本語・英語の解説
- 疑似C、制御フローグラフ、コールグラフ
- 参照元・参照先（Xref）、入口からの呼び出し経路、値の流れ（前方・後方スライス）
- フィールドを読み書きしている場所の一覧
- 関数、文字列、型・クラス、データ、外部 API、セクションの索引
- バイト列・アドレス・名前の検索、ブックマーク、戻る / 進む

### 調べる
- 全体の自動解析
- 目的からの検索（HP、所持金、攻撃力、課金、通信など）。候補を根拠付きで示し、事実・推定・参考を区別する
- 型、引数、構造体レイアウトの推定
- データの表の復元
- 3D 関連の候補探し（深度、ボーン、表示判定、カメラ、照準）
- 名前のない C++ メンバーや関数の候補を Jev で再判定（任意。OpenJev の API キーが必要）
- 2 つのバージョンのバイナリ差分
- 暗号定数とエントロピーの解析、制御フロー平坦化や MBA の難読化解除

### 名前と型を復元する
- Objective-C / Swift のメタデータ、`objc_msgSend` スタブ
- C++ の RTTI / vtable とクラスツリー、Go / Rust のメタデータ
- Itanium C++ / Rust / Swift / MSVC のデマングル
- Unity IL2CPP（`global-metadata.dat` を読み込む）
- Unreal Engine、Cocos2d-x の検出と[型レイアウト](docs/ENGINE_METADATA.md)（PE は PDB にも対応）
- DWARF、ライブラリ関数のシグネチャ照合（HEX-SIG）、型ライブラリ（TIL）
- コード署名の Entitlements 抽出（署名の有効性は検証しない）
- 自動で復元できない部分の手動指定（型、カスタム ABI、スタックスロット、関数チャンクなど）

### 動かす
- ARM64 エミュレータ。ステップ実行、ブレークポイント、レジスタとメモリの監視
- 入力値を変えた戻り値の比較
- 外部の Hex bridge に接続すると、実行時の観測結果を取り込める

### 書き換える・自動化する
- 命令のパッチ（アセンブル、分岐反転、NOP 化）、パッチ済みファイルの保存、パッチ一覧の書き出し・読み込み。ARM64 のみ
- 関数名・変数名・型・コメントの編集と undo / redo
- JavaScript のスクリプトとプラグイン
- AI アナリスト。AI が提案した変更は、承認してから反映される

### 保存と書き出し
- 名前やメモはブラウザ（IndexedDB）に自動保存され、タブ間で同期する
- プロジェクト（`.hexproj`）と変更点（`.json`）の書き出し・読み込み
- HTML / Markdown レポート
- C ヘッダ、JSON、DWARF JSON、BinExport v2、Frida フックの書き出し（対応する形式は読み込みも可能）
- 名前・メモの書き出し・読み込み

### 学ぶ・設定
- ARM64 入門、用語集、練習ガイド
- 表示言語（日本語 / English）、ライト / ダーク、文字の大きさ、解説の書き方

## 主なショートカット

| キー | 操作 |
|---|---|
| `/` `G` `⌘K` | 検索・ジャンプ |
| `Space` | アセンブリと疑似C の切り替え |
| `⌘F` | 疑似C 内の検索 |
| `X` | 参照を表示 |
| `N` / `Y` / `;` | 名前 / 型 / コメントの編集 |
| `Shift+S` / `Shift+Y` / `Shift+E` | スライス / 手動復元 / 書き出し・読み込み |
| `B` | ブックマーク |
| `⌘Z` / `⌘Shift+Z` | 元に戻す / やり直す |
| `A` / `Shift+I` / `Shift+N` | パッチ / 分岐反転 / NOP |
| `Alt+←` `Alt+→` | 戻る / 進む |
| `?` | ヘルプ |

Windows / Linux では `⌘` を `Ctrl` に読み替えます。

## ファイルを端末に残さない

URL に `?ephemeral=1` を付けるか、`localStorage.setItem('hex:no-local-save', '1')` を実行すると、再開用のファイル本体を保存しません。

## 開発

Node.js 22.19 以上が必要です。

```sh
npm ci
npm run check              # すべての検査
npm run check:parallel     # 並列実行
npm test                   # 回帰テスト
npm run userscript:build   # Userscript と配布物のビルド
node scripts/build-wasm.mjs  # WASM エンジンの再ビルド
```

個別のテストは `package.json` の `scripts` にあります。出力を抑えるには `node scripts/run-quiet-command.mjs --label check -- npm run check` を使います。

C++ を変更する PR には生成物（WASM など）を含めません。手順は[ローカル MCP サーバー](docs/LOCAL_MCP.md#c-の変更を検証する場合)を参照してください。

### 構成

| パス | 内容 |
|---|---|
| `index.html`, `css/`, `js/` | Web アプリ |
| `js/binary/`, `js/managed/` | ネイティブ形式とバイトコードの読み込み |
| `js/semantics/`, `js/decompiler/`, `js/analysis/` | 中間表現、デコンパイラ、解析 |
| `js/ui/`, `js/ai/`, `js/userscript/` | 画面、AI 連携、Userscript |
| `cpp/`, `wasm/` | C++20 エンジンと WASM |
| `worker-entry.js`, `migrations/` | 公開版の Cloudflare Worker（認証、AI、配信） |
| `scripts/`, `tools/`, `tests/` | ビルド、検証、テスト |

## ドキュメント

- [目次](docs/README.md)
- [アーキテクチャ](docs/HEX_MASTER_ARCHITECTURE.md)
- [エンジンの C ABI](ABI.md)
- [エンジンの現在のサイズとエクスポート数](docs/generated/FACTS.md)
- [認証のローカル設定](docs/DISCORD_AUTH_LOCAL_SETUP.md)
- [開発のガードレール](docs/ENGINEERING_PROCESS_GUARDRAILS.md)
- [セキュリティ](SECURITY.md)

## ライセンス

プロプライエタリ（All Rights Reserved）です。利用・改変・再配布には権利者の書面による許諾が必要です。詳細は [LICENSE](LICENSE) と [NOTICE](NOTICE) を参照してください。同梱するサードパーティ資産（Capstone、LLVM Demangle、Swift Demangle、Ghidra GDT、Rizin sigdb など）には、それぞれのライセンスが適用されます。
