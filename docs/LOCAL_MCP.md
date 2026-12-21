# ローカル MCP サーバー

Node.js とローカル MCP クライアントから、手元の Mach-O / ELF / PE を解析できます。ブラウザや HTTP サーバーは不要です。**ファイルを開くことと疑似Cに変換することは別で、`decompile_function` は現在 ARM64/AArch64 専用です。** x86_64 のエンジン検証範囲は[サポートマトリクス](SUPPORT_MATRIX.md)を参照してください。

## 接続

Node.js 22 LTS（22.19.0 以上）と、このリポジトリのチェックアウトを用意します。MCP クライアントで、トランスポートを **stdio**、コマンドを `node`、引数を次のように指定します。

```json
["/absolute/path/to/hex-ida/scripts/hex-ida-mcp.mjs", "--root", "/absolute/path/to/binaries"]
```

引数は実際の絶対パスに置き換えてください。`--root` を設定すると、そのディレクトリ内のファイルが対象です。ツールに渡す相対パスは **`--root` 基準**です。省略した場合は**クライアントが起動したサーバープロセスの作業ディレクトリ基準**で、スクリプトやリポジトリの場所が基準ではありません。迷ったら絶対パスを指定してください。

リポジトリのルートから `node scripts/hex-ida-mcp.mjs --help` でオプションを確認できます。起動後は標準入出力で JSON-RPC 2.0 をやり取りし、対話型シェルや HTTP ポートは開きません。

### C++ の変更を検証する場合

C++ の変更を含むソース PR は、生成物をコミットしません。チェックアウトしただけでは同梱 WASM は更新されません。MCP は既定の WASM 経路で同梱のエンジンを使用します。

- PR の `pr-fast-gate` が再ビルドしたときは、そのコミット SHA の実行にある `registry-current-source-wasm`（保存期間1日）を使えます。そこに含まれる `wasm/hex_engine.wasm` と `js/core/hex-engine-wasm.js` を同じ検証用チェックアウトに展開してください。
- 手元で再ビルドする場合も、検証用チェックアウトを対象 SHA に揃え、[CI と同じツールチェーン](../.github/workflows/generated-userscript-main-sync.yml)で `node scripts/build-wasm.mjs` を実行してください。新旧を比較するときは、別コミットの生成物を混ぜないでください。

これは検証用のビルドです。ブラウザ公開版への反映には、ソースのマージ後に[生成物の同期と公開](GENERATED_TRAIN_AUTOMATION.md#production-handoff)が別途必要です。

## 解析の流れ

1. `open_binary` に `{"path":"sample.elf"}` を渡し、形式・アーキテクチャ・検出件数を確認します。
2. `search_symbols` に `{"kind":"function","query":"","limit":20}` を渡すと、関数名を知らなくても先頭20件を取得できます。`offset` で次のページに進みます。名前や文字列で絞るには `query` を、正規表現で探すには空でないパターンと `"regex":true` を指定します。
3. ARM64 の疑似Cを表示するには、返った **関数の開始アドレス**を `decompile_function` の `address` に渡します。例えば `{"address":"0x2102ec"}`。接頭辞 `0x` がない数字は十進数です。`name` でも指定できます。関数の途中を指定した場合は、表示された開始アドレスを指定し直してください。候補が示されない場合は `search_symbols` の一覧を確認してください。
   ELF の `fib@plt` のような検証済みのリンク用スタブも、名前または正確な開始アドレスで開けます。返るのは疑似Cや `fib` の本体ではなく、スタブ自身の逆アセンブル（`kind: "linkage-thunk"`、`representation: "aarch64-disassembly"`）です。`linkage` にリンク時のシンボル名と GOT スロットのアドレスが付き、実行時の呼び出し先を確定するものではありません。

   未リンクの ARM64 Mach-O `.o` で外部関数への BL とローカル文字列への ADRP / ADD の再配置を検証できた場合、`"style":"ida"` は外部名を使った疑似Cを返します。`representation` は `symbolic-pseudocode`、`completeness` は `partial` です。外部関数の実アドレスは未確定です。可変長引数などは不明のまま残る場合があります。入力バイトと呼び出しグラフは変わりません。

   未リンクの ARM64 Mach-O `.o` で `macho-object-relocations-unapplied` が出た場合は、同じ関数に `"style":"relocations"` を指定できます。これは疑似Cではなく、アドレスが未確定の B/BL と、アドレス生成命令などの未適用の再配置を示す逆アセンブルです。たとえば `{"name":"_greet","style":"relocations"}`。ADRP などで機械語から確定できるレジスタは表示しますが、再配置先のアドレスや関数の引数は推定しません。

ほかに `get_class_tree`（クラスとフォルダ）、`get_xrefs`（参照元・参照先）、`find_paths`（呼び出し経路）があります。各ツールの引数は MCP の `tools/list` で確認できます。`open_binary` 以外のツールで `path` を省略すると、現在アクティブなバイナリが対象です。

## 疑似Cの読み方

- ARM64 の静的 ELF で、範囲検査付きの相対オフセット表の各要素が読み取り専用の文字列を指していれば、`ida` は配列の形で表示します。16 バイトのベクトル転送は、終端の NUL まで含めて一致する場合に文字列のコピーとして表示します。
- 呼び出し先が読み込むレジスタと、呼び出し直前に設定された値を照合して引数を補います。この情報だけでは元の C の宣言は確定できません。型と引数の根拠が不足するときは、該当箇所に `arguments unknown` などの注記が残ります。
- `ret` だけの関数が X0 をそのまま返す場合、呼び出し元が下位何ビットを符号付きで読んだかを注記することがあります。DWARF で引数と戻り値の型が分かれば、その型で表示します。
- 表示上の推定と比較するには同じ関数に `"style":"raw"` を指定します。リンクが必要なオブジェクトでは `"style":"relocations"` で命令と再配置を確認できます。

### `partial` の理由を確認する

`decompile_function` の `reason` は主な理由です。`lossReasons` には、引数の推定と末尾呼び出しの復元など、同じ関数に重なる理由を列挙します。`truncated` は返却行数の制限を示す別の項目です。

`decompile_function` に `"includeCallSites":true` を指定すると、ARM64 の IDA 表示で呼び出しの推定が残る場合に、確認できた命令を `callSites` に返します。`address` は呼び出し命令の位置です。直接分岐では `target` が機械語の分岐先です。PLT を経由する場合は PLT のアドレスになります。間接呼び出しでは `register` に分岐先のレジスタ名が入ります。未リンクの Mach-O では再配置先の `symbol` を返します。外部シンボルでは `target` を省略します。同じセクション内で位置を確認できたローカル関数には、リンク前のアドレスも表示します。関数内の確認できた呼び出しをまとめた一覧なので、各行がそれぞれ未解決とは限りません。解析範囲を確定できない場合や、対象が64件を超える場合は一覧を省略します。

| `lossReasons` の値 | 読み方 |
|---|---|
| `unknown-call-arguments` | 表示した引数に加えて、別の引数を渡している可能性があります。間接呼び出しや外部関数の宣言を確認してください。 |
| `dropped-tail-call` | 元の解析で末尾呼び出しを確定できませんでした。表示で復元できても、分岐先の宣言は未確定です。 |
| `arm64-caller-evidence` | 呼び出し前後のレジスタの使い方から推定した値を含みます。 |
| `linked-storage-source-type-unproven` | グローバル変数のアドレスとアクセス幅は判明しています。符号や修飾子は元の C の宣言と異なる可能性があります。 |
| `macho-object-symbolic-imports` | 再配置から外部名を取得しました。アドレスが決まるのはリンク時です。 |
| `unsupported-instructions` | 主解析で扱えない命令があり、互換デコンパイラで表示しています。 |

ELF の動的リンク用エントリ PLT0 は、命令列と動的リンク情報を検証できれば `kind` が `linkage-resolver` になります。`representation` が `aarch64-disassembly` の場合、`complete` は逆アセンブリの対象範囲を確認できたことを表します。
