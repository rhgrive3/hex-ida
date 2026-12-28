# ゲームエンジンのメタデータを確認する

## 操作

- **Unreal** は「ファイル情報」→「Unreal メタデータ復元」を開きます。UHT の登録名、または登録クラスと同じクラスにある `exec` ラッパーに対応する C++ 実装を探します。「本体」は関数一覧と逆アセンブルに反映され、タップで移動できます。元のシンボルと手動リネームは保持します。表示名は現在の解析セッション内で有効です。登録関数や文字列のアドレスは「出典」です。オーバーロードや共有アドレスを一意に区別できない場合はリンクしません。
- **Unity** は「高度な機能」→「解析ツール一覧」→「Unity（IL2CPP）の名前を戻す」で対象ビルドの `global-metadata.dat` を読み込みます。フィールド定義は v24 の型レコード長 92 バイトと v27、29、31 の 88 バイト形式に対応します。宣言の `#番号` は型インデックスです。フィールドのバイト位置は別途ネイティブ情報が必要です。
- **Cocos2d-x** は「ファイル情報」→「Cocos2d-x の検出とクラス推定」を開きます。Scene、Layer、Sprite、Action などで絞り込めます。継承グラフ上で最も近い既知の SDK クラスから役割を推定します。同距離に異なる候補があれば役割を保留します。クラス詳細の仮想関数にはテーブル位置とスロット番号を併記します。参照先の関数開始位置を確認できる行から移動できます。スロットの番号だけで API 名は決めません。

## C++ 仮想関数の推定名

自動解析では、クラスとスロットを一意に結び付けられた仮想関数について、短い本体の分類を推定名と根拠欄に反映します。対象はフィールドの取得・設定、定数返却、即時リターン、ARM64 の整数の加算・減算です。加減算は 16 バイトの関数全体で、同じフィールドを読み、引数を足すか引いて同じ幅で書き戻し、復帰する場合に限ります。長い関数の冒頭だけが一致する場合や別のフィールドに書く場合は対象外です。

`bainary-test` の Coin 系3クラスでは、22関数のうち `Abstruct` の #11 が `getCoinField_Abstruct_v11`、`CountOnly` の #9 が `returnImmediately_Coin_CountOnly_v9` になります。取得するフィールドの意味は不明です。`Abstruct` の #9 は加算と確定できず、RTTI と本体のみの検証では `Coin_Abstruct_vfunc_9` を維持します。加減算は別途 Clang 18 が生成した Score と Inventory のコードで検証します。

## フィールド・型レイアウト

各画面から型名やフィールド名で検索し、型ごとに JSON をコピーできます。ネイティブの情報源は読み込んだ DWARF、または PE に対応する PDB です。PDB は PE の CodeView GUID と age、PDB 内の DBI age を照合します。PE と PDB はそれぞれ 128 MiB までです。PDB の既存 TPI 解析上限は 20 万レコードです。基底クラスや関数を含む部分的なリストでも読み取れたデータメンバーを表示し、完全性の判定は保留します。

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
