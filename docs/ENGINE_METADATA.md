# ゲームエンジンのメタデータを確認する

## 操作

- **Unreal** は「ファイル情報」→「Unreal メタデータ復元」を開きます。UHT の登録名、または登録クラスと同じクラスにある `exec` ラッパーに対応する C++ 実装を探します。「本体」は関数一覧と逆アセンブルに反映され、タップで移動できます。元のシンボルと手動リネームは保持します。表示名は現在の解析セッション内で有効です。登録関数や文字列のアドレスは「出典」です。オーバーロードや共有アドレスを一意に区別できない場合はリンクしません。
- **Unity** は「高度な機能」→「解析ツール一覧」→「Unity（IL2CPP）の名前を戻す」で対象ビルドの `global-metadata.dat` を読み込みます。フィールド定義は v24 の型レコード長 92 バイトと v27、29、31 の 88 バイト形式に対応します。宣言の `#番号` は型インデックスです。フィールドのバイト位置は別途ネイティブ情報が必要です。
- **Cocos2d-x** は「ファイル情報」→「Cocos2d-x の検出とクラス推定」を開きます。Scene、Layer、Sprite、Action などで絞り込めます。継承グラフ上で最も近い既知の SDK クラスから役割を推定します。同距離に異なる候補があれば役割を保留します。クラス詳細の仮想関数にはテーブル位置とスロット番号を併記します。参照先の関数開始位置を確認できる行から移動できます。スロットの番号だけで API 名は決めません。版が決まらないときは、その理由（異なる版が混在、版の文字列もビルドパスもない、公式と違う書き方、文字列の走査が途中）を表示します。版の文字列は `cocos2d-x 2.2.6` と `cocos2d-x-3.17.2` の両形式を読みます。

## C++ 仮想関数の推定名

推定名は「推定」と付けて、関数一覧、コード横の一覧、検索欄、関数の概要と各表示に出します。元のシンボル名とアドレスは置き換えません。確からしさが低いものは名前として扱いません。検索をアドレス順か名前順で見るときは、元の名前に一致した関数の後に並びます。大きさ順と優先度順では、選んだ順が先です。

自動解析では、クラスとスロットを一意に結び付けられた仮想関数について、短い本体の分類を推定名と根拠欄に反映します。対象はフィールドの取得・設定、定数返却、即時リターン、ARM64 の整数の加算・減算です。加減算は 16 バイトの関数全体で、同じフィールドを読み、引数を足すか引いて同じ幅で書き戻し、復帰する場合に限ります。長い関数の冒頭だけが一致する場合や別のフィールドに書く場合は対象外です。

### 分岐と呼び出し先の解析

ARM64 の WASM 自動解析では、4,096 バイト以内の関数について、入口から到達できる分岐をたどります。直接呼び出した関数の通常の復帰経路すべてで比較結果を 0 または 1 にして返すことを確認し、戻り値のコピーと条件分岐を調べます。異なる判定関数が2個以上あり、同じ真偽のときに共通の関数を呼び出す場合、推定名に `check…Conditions` を使います。根拠欄には判定関数の数と分岐の数を表示します。

判定結果をそのまま返す中継関数や単一の末尾ジャンプを含め、最大4段先まで追跡します。複数の中継関数が同じ判定関数を呼ぶ場合は1個と数えます。分岐側では呼び出し直後の6命令までを調べ、経路の合流や上書きで戻り値を追えなくなった場合、その候補を外します。呼び出しの循環や深さの超過も同様です。

判定に使う間接呼び出しは、同じ基本ブロックで仮想関数表のアドレスと8バイト幅のスロットを特定し、RTTI の記録が指す実装が一意な場合に追跡します。表を直接読む形と、オブジェクトに表を設定して直後に読み戻す形に対応します。呼び出し元のクラスやスロット番号だけでは確定しません。相対32ビット形式の表や、呼び出し先が競合するスロットは対象外です。

根拠欄には、共通処理を呼ぶ判定すべてで実行条件がそろった場合に限り、値の一致時と不一致時のどちらに実行されるかを表示します。仮想関数表の行数が上限（131,072行）を超えた場合、間接呼び出しは「未確認」と表示します。手動 JS モードでは従来の短い関数の分類を利用できます。

`bainary-test` では Coin 系3クラスの22関数のうち、`Abstruct` #11 が `getCoinField_Abstruct_v11`、`CountOnly` #9 が `returnImmediately_Coin_CountOnly_v9` になります。取得するフィールドの意味は不明です。呼び出し先を含めた検証では、次の2件を追加で確認しました。

| 所属とスロット | 判定関数 | 分岐 | 推定名 |
|---|---:|---:|---|
| Coin::Abstruct #9 | 4 | 6 | `checkCoinConditions_Abstruct_v9` |
| Medal::Default #8 | 5 | 9 | `checkMedalConditions_Default_v8` |

`Coin::Abstruct` #9 の6か所はいずれも、比較した値が一致しない場合に共通の処理へ進みます。いずれも1段先で判定結果が生成されます。到達可能な間接呼び出し33か所のうち、これらの判定と RTTI で結び付いたものは0件です。比較対象のフィールド名や、残高の加算は確認できません。加減算と条件分岐は Clang 18 でコンパイルした Score、Inventory、Form のコードでも検証しています。

## フィールド・型レイアウト

各画面から型名やフィールド名で検索し、型ごとに JSON をコピーできます。ネイティブの情報源は読み込んだ DWARF、または PE に対応する PDB です。PDB は PE の CodeView GUID と age、PDB 内の DBI age を照合します。PE と PDB はそれぞれ 128 MiB までです。PDB の既存 TPI 解析上限は 20 万レコードです。基底クラスや関数を含む部分的なリストでも読み取れたデータメンバーを表示し、完全性の判定は保留します。

#### PDB の分割されたフィールド一覧（REG-PDB-LF-INDEX）

1 レコードに収まらない `LF_FIELDLIST` は、末尾の `LF_INDEX`（`u16 0x1404`、`u16 0`、`u32 型索引`）で続きのリストを指します。`parseTpiStream()` は続きをたどり、メンバーと列挙値を元の順序で扱います。各レコードは自分のメンバーだけを持ち、`continuation` に続きの型索引と、その先の件数を持ちます。並び全体を読むときは `fieldListSegments()` を使います。

次の場合はリンクを採用せず、型もストリームも不完全のままにします。理由と件数は `fieldListIssues` とプロバイダーの診断に出ます。

- `malformed`: `LF_INDEX` が末尾にない、4 バイト境界にない、途中で切れている、またはパディングが 0 でない
- `missing`: 続きの型索引が範囲外、または予算切れで読めていない
- `not-a-field-list`: 続きが別の種類のレコード
- `cycle`: 自己参照または循環
- `count-mismatch`: 子要素の件数（分割された型では連結後の件数）が構造体の宣言と違う
- `unbacked-reference`: 基底クラスやメソッドが指すレコードがない、または種類が違う（分割の有無によらない）

宣言件数は 16 ビットなので、65,536 件以上の型では下位 16 ビットだけを照合します（70,000 件の宣言は 4,464）。

静的メンバー（`LF_STMEMBER`）には型と名前だけがあり、オフセットはありません。リストの `statics` と `aggregates()` の `staticMembers` に分けて返し、宣言件数にはインスタンスメンバーと合わせて数えます（REG-PDB-STATIC-MEMBER）。画面のレイアウトには、これまでどおりインスタンスメンバーだけを出します。

C++ のクラスが持つ子要素も数え、宣言件数と一致した型だけを完全とします（REG-PDB-CLASS-CHILDREN）。

| 子要素 | 数え方 | 指す先の条件 |
| --- | --- | --- |
| 基底クラス `LF_BCLASS`、`LF_BINTERFACE` | 1 | 構造体・クラス（前方宣言も可）、`LF_INTERFACE` |
| 仮想基底 `LF_VBCLASS`、`LF_IVBCLASS` | 1 | 構造体・クラスと、ポインター |
| 仮想関数表 `LF_VFUNCTAB` | 1 | ポインター |
| メソッド `LF_ONEMETHOD` | 1 | `LF_MFUNCTION` |
| 多重定義 `LF_METHOD` | 多重定義の数 | 同じ件数の `LF_METHODLIST`。各項目はそれより前にある `LF_MFUNCTION` を指す |
| 入れ子の型 `LF_NESTTYPE`、`LF_NESTTYPEEX` | 1 | 存在する型 |
| 位置付きの仮想関数表 `LF_VFUNCOFF` | 1 | ポインター |
| フレンド `LF_FRIENDCLS`、`LF_FRIENDFCN` | 1 | 存在する型 |
| アクセスの変更 `LF_MEMBERMODIFY` | 1 | 構造体・クラス |

`aggregates()` は `bases`、`virtualBases`、`hasVtablePointer` も返します。基底クラスのメンバーは派生クラスの `members` に混ぜません。`LF_METHODLIST` は件数と指す先の種類だけを調べ、メソッドの引数や戻り値は読みません。これ以外の子要素は長さが分からないため、そこで読むのをやめて不完全にします。最後の 3 行と `LF_INTERFACE` は Microsoft の `cvinfo.h` の定義に従いますが、clang と手元の MSVC の PDB には現れず、合成データだけで確認しています。

画面のレイアウトは、全メンバーを読めた型の `source` を `PDB`、一部だけの型を `PDB (partial)` とします（REG-PDB-PARTIAL）。

メンバーと変数の型は次のように表します。

- ビットフィールド（REG-PDB-BIT-FIELD）: `unsigned : 5` のように元の型と幅を示し、`bitOffset`、`bitSize`、格納単位の大きさを持ちます。画面では先頭のビットも `unsigned : 5 (bit 3)` と示します。型レコード単独では、単位からはみ出すものは壊れたレコードと区別できないため `unknown` です。構造体の中では次の「ビットフィールドの位置」で判断します。
- 配列（REG-PDB-ARRAY）: 全体の大きさを要素の大きさで割り、`short[2][3]` のように示します。`int tail[][3]` のように 0 バイトの配列や割り切れない配列は、分からない次元だけ `[]` とし、完全とはしません。詰め物を含むベクトルの配列と区別できない型は、下の「配列とベクトルの曖昧さ」のとおり完全とはしません。配列と修飾型を通過するたびに深度を加算し、上限を超える型は完全としません（REG-PDB-ARRAY-DEPTH）。関数の引数の中の配列は、これまでどおり `int[]` です。
- 列挙値（REG-PDB-ENUM-64）: 2^53 を超える値は BigInt で持ちます。値は記録のままです。clang 18 は `__int64` の列挙型の -1 を 2^64 - 1 と書くため、符号は `LF_ENUM` の元の型で判断します。

##### 前方宣言（REG-PDB-FORWARD）

メンバー、ポインター、参照、修飾型、配列、関数の引数と戻り値は、多くの場合 `struct Node;` という宣言のレコードを指します。宣言には大きさもメンバーもないため、同じ PDB の定義を 1 つに決められるときだけ、その大きさと完全性を使います。型レコードの走査が途中で止まった場合は、未読の範囲に別の定義があり得るため、定義からサイズも完全性も補いません（REG-PDB-FORWARD-EXTENT）。定義の中身へは降りないので、自分自身へのポインターを持つ型も循環にはなりません。

| 状態 | 大きさ | 完全 |
| --- | --- | --- |
| 固有名が一致する定義が 1 つで、メンバーの件数まで一致 | 定義の値 | はい |
| 定義はあるが、件数の不一致や未知の属性がある | 定義の値 | いいえ |
| 固有名がなく（clang の C など）、名前と種類だけが一致 | 定義の値 | いいえ。別のファイルに同名の別の型があり得る |
| 固有名がファイル間で重複し得る | 定義の値 | いいえ |
| 宣言なのに大きさ、件数、メンバーがある | 定義の値 | いいえ |
| 定義がない、複数ある、表示名や共用体かどうかが食い違う | なし | いいえ |

固有名が重複し得るのは、関数内の型、無名名前空間の型（`?A0x…` は clang ではファイル名のハッシュで、別のディレクトリの同名ファイルと重なる）、ファイル内の変数を引数に取るテンプレート、clang の `<lambda_0>` や `<unnamed-type-v>`、MinGW の `_ZTS3$_0`、`_ZTSZL1fvE1L`、`_ZTSN12_GLOBAL__N_11HE` などです。clang 18 は、2 つのファイルの `static` 関数 `f` にある別々の型に同じ `.?AUL@?1??f@@YAHXZ@` を書きます。cl は末尾にファイルのハッシュを付けるので、その場合は使えます。列挙型では元の型も宣言と一致する必要があります。cl は C の型にも固有名を書きます。同名の別の型が C のファイルにあり、片方の定義がデバッグ情報にない場合だけは見分けられません。

##### ビットフィールドの位置（REG-PDB-BIT-POSITION）

`aggregates()` のメンバーと画面のフィールドは、`bits` に次の値を分けて持ちます。

- `startBit`: 構造体の先頭からのビット位置
- `firstByte`、`byteLength`: 実際に占めるバイトの範囲
- `unitBits`: 宣言された型の幅
- `bitSize`: フィールドの幅

`-mno-ms-bitfields`で clang が作る `unsigned a:28, b:7;` では、b は位置 0 の `unsigned` のビット 28 と書かれ、3〜4 バイト目にまたがります。`int w:40` のように型より幅が広いものもあります。これらは構造体の末尾までに収まり、前後のメンバーと重ならず、次に述べる別の位置もない場合に完全とします。画面では `unsigned : 7 (bit 28)` と示し、型の大きさは占有範囲と違うため出しません。

`LF_BITFIELD` の位置は 1 バイトなので、clang は 256 で割った余りを書きます。60 ビットの `packed` フィールドが 6 つ続くと、6 つ目の実際の位置は 300 ですが、記録は 44 です。幅も同じで、`unsigned w:260` は 4 ビットと書かれます。位置を 1 つに決められない理由は `reason` に入ります。別の位置も構造体に収まる場合は、`candidates`（最大 8 件）と `candidateCount` も返します。

| `reason` | 状態 | `startBit` |
| --- | --- | --- |
| `position-modulo-256` | 次のメンバーまで、またはメンバーの順序が当てにならなければ構造体の末尾までに、別の位置も収まる | `null` |
| `member-order` | メンバーが並び順どおりなら 1 つに決まるが、別の位置も構造体には収まる | 並び順による位置 |
| `conflict` | ほかのメンバーと重なる、または隣のビットフィールドがどこにも収まらない | 記録の位置 |

`member-order` を証明とみなさないのは、無名の共用体と無名のビットフィールドが PDB に残らないためです。`union { struct { u64 a:20, :64, :64, :64, :64; unsigned b:20; }; struct { u64 :64; int z; }; }` の b は 276 にありますが、記録は 20 で、z の手前に見えます。

型の単位からはみ出すフィールドは、`reason` があれば完全としません。単位に収まるフィールドは cl の通常の配置と同じ記録なので、型は従来どおり完全とし、位置が決まらないことを `bits` だけで示します。ただし、メンバーが並び順どおりの構造体と、はみ出すフィールドがある構造体では、`position-modulo-256` のフィールドも完全としません。画面では、完全でなく `startBit` が `null` のフィールドを `(bit 44 + 256n)` と示します。

##### 配列とベクトルの曖昧さ（REG-PDB-VECTOR）

clang は `ext_vector_type(3)` の `float` を、12 バイトの `LF_ARRAY` として書きます。詰め物を含む大きさは 16 バイトなので、3 要素の配列は 48 バイトになり、`float[4][3]` と同じレコードです。型には `ambiguity` を付け、`reason: 'padded-vector'` と、`{ dims: [4, 3] }`、`{ dims: [3], vectorLength: 3, vectorBytes: 16 }` の候補を持たせます。JSON の `type` は `float[4][3]` のままで、完全とはしません。画面では「型未確定」と示し、配列と、1 本 16 バイトの 3 成分ベクトルを 3 本並べた配列を併記します。配列の要素数が求まらない場合は `[]` を残し、「要素数不明」と示します。

コンパイラーの情報から決められるかも調べましたが、使っていません。

- 同じ内容のレコードはリンカーが 1 つにまとめます。clang の 2 つのファイルで `struct S { float m[4][3]; }` と `struct S { V3 m[3]; }` を定義すると、配列も構造体も 1 つになり、`LF_UDT_SRC_LINE` だけが 2 件残ります。配列のレコードから元のファイルへは戻れません。
- cl は `LF_UDT_MOD_SRC_LINE` で型とモジュールを対応させますが、一覧は網羅的ではありません。SerialCOM の PDB（cl 19.33、リンク対象 46 モジュール）では 48,728 型に対応があり、2 モジュール以上を持つものは 16 型だけです。12,208 件の定義には対応がなく、5 モジュールには `S_COMPILE3` がありません。
- `S_COMPILE3` はモジュール内のコードのコンパイラー名で、型の出どころは示しません。混在した PDB では、cl のモジュールがあっても clang の型を否定できません。

cl にはこのベクトル型がなく、`__m128` などは共用体か構造体として書きます。SerialCOM の PDB の多次元配列 11 件には、この曖昧さを持つものはありません。

続きを読む量には上限があります。

- 画面のレイアウト: 続きのレコードから読むフィールドは合計 10 万件まで。収まらない型は、以前と同じく最初のレコードの分だけを出し、残りの枠は後の型に使います。
- `aggregates()`: インスタンスメンバーだけの型、静的メンバーもある型、分割された型、クラスの順に処理します。分割された型では、返すメンバー、静的メンバー、基底とレコードを 1 件ずつ数えます。合計が `maxRecords`（既定 20 万）に収まらない型は飛ばし、`budget-exhausted` を返します。分割されていないリストは最初の展開だけを対象外とし、同じリストの再展開には同じ上限を適用します（REG-PDB-SHARED-COPIES）。型名の予算が先に尽きた場合、名前とオフセットは残り、型は `unknown` になります。

解析は既存の JS プロバイダーに置いています。共有エンジンには MSF・TPI の解析がなく、連結だけを移すと、解析済みの型表を境界の両側に持つことになるためです。処理時間は、実際の PDB では連結の追加前後で測定のばらつきの範囲です（Node 22.24.0、40 回の中央値を 2 組）。1.3 MB の TPI は追加前 9.2〜9.6 ms、追加後 9.2〜10.0 ms、0.4 MB の TPI は追加前 2.1〜2.2 ms、追加後 2.1〜2.9 ms でした。約 20 万件のリストがすべて連結された極端な入力では、約 0.4 秒が約 0.7 秒になります。

クラスの子要素の確認には MSVC 製の `UnrealEditor-SERIALCOM.pdb`（TPI 45 MB、下記）を使いました。定義のある構造体・クラス 60,149 件のうち、件数まで一致したものは 1,073 件から 60,149 件に増え、メンバー 37,101 件、静的メンバー 5,027 件、基底 14,271 件の内容は llvm-pdbutil の出力と一致しました。TPI の解析は 1.1〜1.3 秒から約 1.4 秒になります。

前方宣言の解決先は、同じ PDB で llvm-pdbutil と 29,389 件中 29,243 件が一致しました。残りの 146 件は、関数内の型など、固有名が重複し得るため完全としないものです。完全な型を持つメンバーは 37,101 件中 16,604 件から 36,381 件に増え、名前が変わった型と、完全でなくなった型はありません。ビットフィールドは、無作為に作った 16,000 個の構造体の 205,109 フィールドを clang の `-fdump-record-layouts-complete` と比べ、位置と幅の誤りは 0 件です（`startBit` が `null` のものは 1,248 件で、候補はすべて正しい位置を含む。位置は正しいが、型を完全としないものは 22,689 件）。

テストの DLL と PDB は LLVM 18.1.3（clang、lld-link、llvm-pdbutil）で作りました。分割の再現には、メンバーが数千ある構造体を使います。名前が 40 文字なら、1,255 件ごとに分かれます。

```sh
clang --driver-mode=cl --target=x86_64-pc-windows-msvc /c /Z7 /GS- /Zl wide.cpp /Fowide.obj
lld-link /dll /noentry /debug /nodefaultlib /export:entry wide.obj /out:wide.dll /pdb:wide.pdb
llvm-pdbutil dump -types wide.pdb        # LF_INDEX continuation = 0x…
llvm-pdbutil yaml2pdb -pdb=split.pdb split.yaml  # 小さな分割済み PDB
```

Unity ではリトルエンディアンの 64 ビットで `g_MetadataRegistration`、`g_FieldOffsetTable`、`g_Il2CppTypeDefinitionSizesTable`、`g_Il2CppTypeTable` のシンボルが残る場合、各表の参照と型数を照合して型詳細で読み取ります。インスタンスと静的領域は別の基準位置です。値型の登録表はボックス化した場合の位置を含み得ます。定数や負の特殊値の位置は未確定です。型数の一致だけで別ファイルが同一ビルドかは保証できません。

シンボル削除、最適化、インライン化、未対応の形式、解析上限などで失われた名前や配置は復元できない場合があります。宣言順から位置を推測する処理はありません。表示内容はファイルに書き戻しません。

## 公開データでの確認方法

各リンク先の固定リビジョンから下記ファイルを入手し、リポジトリ名のディレクトリにファイル名だけで保存します。外部バイナリは実行しません。

- [Lumos](https://github.com/rahul-anand/Lumos/tree/c6bd2d3b6111a6a6eac1cc044e2d06de354802a9/Xcode/UnityBuild) の `Data/Managed/Metadata/global-metadata.dat`、`Classes/Native/` の `Il2CppMetadataRegistration.c`、`Il2CppCompilerCalculateTypeValues.cpp`、`Il2CppCompilerCalculateTypeValues1.cpp`
- [unity-react-native-demo](https://github.com/yurykorzun/unity-react-native-demo/tree/33e082fc8aa4909546e59085a9fbf68ec95c6fa5/ReactNative/iosUnity) の `Data/Managed/Metadata/global-metadata.dat` と `Classes/Native/Il2CppMetadataRegistration.c`
- [TinyFileDialogsUE4](https://github.com/Doublezer0/TinyFileDialogsUE4/tree/1df7317d39433618252e3827d6c50f415f43e37a) の `Binaries/Win64/UE4Editor-TinyFileDialogs.dll` と `Intermediate/Build/Win64/UE4Editor/Inc/TinyFileDialogs/TinyFileDialogsLib.gen.cpp`
- [Unreal_Engine_SerialCOM_Plugin](https://github.com/videofeedback/Unreal_Engine_SerialCOM_Plugin/tree/bd3b2ee44cec7016fe64975c2d03ffd7fda20a2d/SerialCOM) の `Binaries/Win64/UnrealEditor-SERIALCOM.dll` と同名の PDB、`Intermediate/Build/Win64/UnrealEditor/Inc/SERIALCOM/UHT/SerialCom.gen.cpp`、`Source/SERIALCOM/Public/SerialCom.h`

```sh
node --test tests/metadata-engine-bindings.test.mjs tests/metadata-entitlements-unreal.test.mjs
node tools/verify-engine-metadata.mjs /path/to/fixtures
HEX_ENGINE=js node tools/verify-engine-metadata.mjs /path/to/fixtures
gh release download fixtures-bainary-test --repo rhgrive3/hex-ida -D /tmp/bainary-test
node tools/verify-engine-metadata.mjs /path/to/fixtures /tmp/bainary-test/bainary-test
```

| 入力 | 照合結果 |
| --- | --- |
| Lumos | 2,470 型、9,131 フィールド。生成された表 1,473 個で件数が一致し、名前付きアクセサー 5,268 件の順序と名前が一致 |
| unity-react-native-demo | 3,187 型、12,658 フィールド。登録表の型数と一致 |
| TinyFileDialogsUE4 | UHT 関数 6 件中 6 件が同名の実装エクスポートと一致 |
| SerialCOM | UHT 関数 25 件中 25 件が一致。USerialCom は 88 バイト。6 メンバーの位置は 48、56、64、72、80、84。異なる DLL と PDB の組み合わせは拒否 |
| bainary-test | 公式表記とパスが 2.2.6 で一致。部分解析で関連クラス 1,674 件、Layer 系 245 件、CCLayer のリンク 146 件 |

Cocos2d-x の版の表記と基底クラスは [公式 2.2.6 ソース](https://github.com/cocos2d/cocos2d-x/tree/1fc007df0ed6f01ef458083504260d0752d19049/cocos2dx) の cocos2d.cpp、CCLayer.h、CCScene.h、CCNode.h、CCSprite.h、CCAction.h などから確認できます。サンプルに含まれるエンジンの派生版や変更点は判定していません。

手動ツールでは既存の WASM 優先のデマングラーと仮想関数表スキャナーを利用します。IL2CPP と PDB のフィールド抽出は既存の JS パーサーが持つ範囲検証、文字列表、型情報をそのまま利用するため同じワーカーで行います。型の照合と画面用の分類は既存のオブジェクトを参照し、大きな型グラフの再転送を避けます。Node 24.22.3 の単独実行例で同期 IL2CPP 解析は Lumos が 92 ms、unity-react-native-demo が 72 ms でした。自動解析の関数本体の分類は共有 WASM エンジンで行います。
