/*
 * 表示言語。既定は日本語。
 *
 * このアプリは「アセンブリを触ったことがない人」が読むことを前提にしているので、
 * 日本語が第一言語で、英語は補助。t('key', {変数}) で文字列を取り出す。
 */

import { uiRoot } from './ui-root.js';

const STRINGS = {
  ja: {
    /* ── Plugins ── */
    'plugins.title': 'プラグイン',
    'plugins.hint': 'JavaScript ファイルを追加して、独自の解析処理を実行できます。読み込んだプラグインはこの画面から実行できます。',
    'plugins.review': '実行前にプラグインの内容を確認してください。\nプラグインにはネットワーク通信用の API を公開していません。',
    'plugins.count': '登録済みプラグイン（{n}）',
    'plugins.empty': 'まだありません',
    'plugins.origin': '取得元: {origin}',
    'plugins.run': '実行する',
    'plugins.view': '中身を見る',
    'plugins.remove': '削除',
    'plugins.removed': '削除しました',
    'plugins.file': 'ファイルから読み込む',
    'plugins.tooLarge': 'プラグインが大きすぎます（512 KB まで）。',
    'plugins.loadError': '読み込めません',
    'plugins.fileError': 'ファイルを読み込めませんでした。',
    'plugins.url': 'URL から読み込む',
    'plugins.urlHint': 'プラグインの JavaScript ファイルの URL（https://）を入力してください。',
    'plugins.fetch': '取得',
    'plugins.fetching': '取得中…',
    'plugins.urlError': 'URL から読み込めませんでした。URL と接続状況を確認してください。',
    'plugins.example': 'サンプルを見る',
    'plugins.exampleTitle': 'プラグインの書き方',
    'plugins.exampleHint': 'この形式で .js ファイルを作成し、「ファイルから読み込む」から登録してください。',
    'plugins.installExample': 'このサンプルを登録',
    'plugins.exampleOrigin': 'サンプル',
    'plugins.legacyExampleNotice': '旧版の同梱サンプルです。大きいファイルでは取得上限に達することがあります。',
    'plugins.previousExampleNotice': '旧版の同梱サンプルです。一部のサイズが不明な場合の件数表示がありません。',
    'plugins.previewCurrentExample': '最新版のサンプルを見る',
    'plugins.installError': '登録できません',
    'plugins.installed': '登録しました',
    'plugins.installFailed': 'プラグインを登録できませんでした。',
    'plugins.confirm': '中身を確かめる',
    'plugins.install': '全文を確認して登録',
    'plugins.reviewSource': '全文（{n} 文字）を表示しています。登録前に内容を確認してください。',
    'plugins.added': '{n} 件を登録しました',
    'plugins.running': '実行しています…',
    'plugins.error': '実行中にエラーが発生しました。内容を確認してください。',
    'plugins.finished': '完了しました。',
    'plugins.outputLabel': 'プラグインの出力',
    'plugins.outputEntries': '出力 {n} 件。',
    'plugins.outputScroll': '必要に応じて出力欄をスクロールできます。',
    'plugins.runTimeout': '制限時間を超えたため、プラグインを停止しました。',
    'plugins.done': '— 完了 —',
    'plugins.runFailed': 'プラグインの実行に失敗しました。',
    'plugins.invalidUrl': '有効な HTTPS URL を指定してください。',
    'plugins.httpsOnly': 'プラグインの URL は https:// のみ使用できます。',
    'plugins.emptySource': '中身が空です。',
    'plugins.invalidDefinition': '不正なプラグイン定義形式です。',
    'plugins.metadataLimit': 'プラグイン定義メタデータサイズが上限を超えています。',
    'plugins.noDefinition': 'プラグインが登録されていません（hex.plugin({…}) を呼び出してください）。',
    'plugins.cancelled': 'キャンセルされました。',
    'plugins.redirect': 'リダイレクト先の URL は https:// のみ使用できます。',
    'plugins.unknownSize': '応答サイズを確認できないため、安全のため読み込みを中止しました。',
    'plugins.timeout': '取得がタイムアウトしました。接続状況を確認して再試行してください。',
    'plugins.notFound': 'そのプラグインが見つかりません。',
    'plugins.changed': 'プラグイン定義が保存内容と一致しません。再読み込みしてください。',
    'plugins.definitionLimit': 'プラグイン定義が不正または上限（{max}件）を超えています。',
    'plugins.httpError': '取得できませんでした（HTTP {status}）。',
    'plugins.discoverError': '読み込めませんでした: {error}',
    'plugins.saveError': 'プラグインを保存できませんでした: {error}',
    'plugins.fetchError': '取得に失敗しました: {error}',
    'plugins.exampleName': '大きい関数を並べる',
    'plugins.exampleDescription': '索引の先頭最大256件から、バイト数の大きい関数を最大30件表示します。',
    'plugins.exampleSampleScope': '索引の先頭最大256件を対象とするサンプルです。ファイル全体の順位ではありません。',
    'plugins.exampleNoFunctions': '索引に関数がまだありません。関数の索引を開き、読み込み後に再実行してください。',
    'plugins.examplePartialSizes': '対象{sampled}件のうちサイズが分かるのは{available}件です。その中から{shown}件を表示します。',
    'plugins.exampleUnknownSizes': 'この範囲でサイズが分かる関数はありません。先頭の関数を最大10件表示します（サイズ順ではありません）。',
    'plugins.instructions': ' 命令',

    /* ── Patches ── */
    'patches.title': 'パッチ',
    'patches.hint': '命令を書き換えて「こうしたらどうなるか」を試す道具です。元のファイルには書き込みません。\nスイッチで一時的にオフにでき、オフのものは保存にもエミュレータにも入りません。',
    'patches.here': 'この箇所を書き換える（{addr}）',
    'patches.byAddress': 'アドレスを指定して書き換える',
    'patches.chooseAddress': '場所を指定',
    'patches.invalidAddress': 'アドレスの形が違います',
    'patches.addressHint': '書き換えたい命令のアドレスを入れてください。',
    'patches.export': '書き換えたファイルを保存（{activeCount} 件）',
    'patches.count': '書き換えの一覧（{total} 件・有効 {activeCount}）',
    'patches.empty': 'まだありません',
    'patches.emptyHint': '命令を長押し（右クリック）して「書き換える」から作成できます。',
    'patches.on': '有効',
    'patches.off': 'オフ',
    'patches.disable': '一時的にオフにする',
    'patches.enable': '有効に戻す',
    'patches.jump': 'この場所へ移動',
    'patches.edit': '書き換え直す',
    'patches.undo': 'この書き換えを取り消す',
    'patches.undone': '取り消しました',
    'patches.enableAll': '全部有効にする',
    'patches.disableAll': 'すべてオフにする（元の動作で試す）',
    'patches.overlaps': '{failed} 件は他のパッチと重なるため有効にできませんでした',
    'patches.save': 'パッチファイルとして保存',
    'patches.copyOffsets': 'オフセット一覧をコピー',
    'patches.offsets': 'オフセット一覧',
    'patches.load': 'パッチファイルを読み込む',
    'patches.clear': '全部取り消す',
    'patches.confirmClear': 'すべてのパッチを取り消しますか？',
    'patches.clearWarning': '{total} 件の書き換えをすべて取り消します。元に戻せません。',
    'patches.cleared': 'すべてのパッチを取り消しました',
    'patches.signing': '書き換えた実行ファイルは元のバックアップを残したうえで扱ってください。iOS の実行ファイルは署名されているため、書き換えたものを実機で動かすには再署名が必要です（他のプラットフォームでも整合性チェックや署名の更新が必要な場合があります）。\n（このツールは解析と実験のためのものです。）',
    'patches.cannotEnable': '有効にできません',
    'patches.overlap': '有効な別のパッチと重なっています。',
    'patches.disabled': 'オフにしました（一覧には保持されます）',
    'patches.enabled': '有効にしました',

    /* ── アプリの骨格 ── */
    'app.title': 'Hex',
    'app.noFile': 'ファイル未選択',
    'app.noFileSub': 'Mach-O / ELF / 生バイナリ',
    'nav.history': '解析の履歴',
    'nav.back': '前の場所へ戻る',
    'nav.forward': '次の場所へ進む',
    'nav.location': '現在位置',
    'nav.workspace': '解析の入口',
    'nav.mode': '表示の切り替え',
    'nav.actions': '現在位置と操作',
    'btn.forward': '進む',
    'btn.open': '開く',
    'btn.more': '⋯',
    'btn.done': '閉じる',
    'btn.ok': 'OK',
    'btn.cancel': 'キャンセル',
    'btn.back': '戻る',
    'btn.next': '次へ',
    'btn.prev': '前へ',
    'btn.go': '移動',
    'btn.find': '検索',
    'btn.stop': '停止',
    'mode.asm': 'アセンブリ',
    'mode.hex': '16進',
    'btn.investigate': '調べる',
    'btn.overview': '自動解析',
    'btn.tools': '解析',
    'btn.features': '機能',
    'btn.sections': 'セクション',
    'btn.functions': '関数',
    'btn.overflow': 'その他',
    'btn.strings': '文字列',
    'btn.struct': '構造',
    'btn.jump': 'ジャンプ',
    'btn.search': '検索',
    'btn.select': '選択',
    'btn.explainToggle': '解説',
    'btn.learn': '学習',
    'btn.help': 'ヘルプ',
    'btn.glossary': '用語集',
    'btn.settings': '設定',
    'btn.openFile': 'ファイルを開く…',
    'btn.sample': 'サンプルを開く',
    'btn.all': '全部',
    'btn.copy': 'コピー',
    'btn.clear': '解除',

    /* ── 空の画面 ── */
    'empty.title': 'バイナリ解析',
    'empty.text': 'ファイルはこの端末の中だけで解析します',
    'empty.raw': '生バイナリ',
    'empty.pseudo': '疑似C（ARM64）',
    'empty.drop': 'ここにドロップしても開けます',
    'empty.firstTime': '',

    /* ── 列見出し ── */
    'col.address': 'アドレス',
    'col.hex': '16進',
    'col.instruction': '命令',
    'col.ascii': '文字',
    'col.meaning': '意味',

    /* ── 状態表示 ── */
    'status.rows': '{n} 行',
    'status.loading': '読み込み中…',
    'status.reading': '{name} を開いています',
    'status.analyzing': '解析中…',
    'status.elapsed': '{s} 秒経過',
    'status.slowHint': '大きなファイルは時間がかかります。',
    'status.rowOf': '{cur} / {total}',
    'status.data': 'データ',
    'status.saveFailed': '自動保存に失敗',
    'status.memoRecovery': 'メモの復旧',

    /* ── ファイル情報 ── */
    'file.title': 'ファイル情報',
    'file.group.file': 'ファイル',
    'file.name': '名前',
    'file.size': 'サイズ',
    'file.format': '形式',
    'file.group.macho': 'Mach-O ヘッダ',
    'file.type': '種類',
    'file.cpu': 'CPU',
    'file.cpuSub': 'CPU 詳細',
    'file.magic': 'マジックナンバー（magic）',
    'file.flags': 'フラグ',
    'file.platform': '対象 OS',
    'file.uuid': 'UUID',
    'file.loadCommands': 'ロードコマンド',
    'file.dylibs': 'リンク済みライブラリ',
    'file.codeSignature': 'コード署名',
    'file.present': 'あり',
    'file.none': 'なし',
    'file.sliceOffset': 'このスライスの位置',
    'file.entry': 'エントリポイント',
    'file.encryption': '暗号化',
    'file.group.code': 'コード領域',
    'file.group.notes': '注意',
    'file.group.symbols': 'シンボル',
    'file.symbolCount': '見つかった名前',
    'file.functionCount': '関数の数',
    'file.rawOnly':
      'Mach-O ヘッダが見つからなかったため、ファイル全体を生のバイト列として表示しています。' +
      '「ジャンプ」で位置を移動でき、「アセンブリ」タブで ARM64 として逆アセンブルできます。',

    /* ── セクション ── */
    'sections.title': 'セクション',
    'sections.arch': 'アーキテクチャ（CPU の種類）',
    'sections.raw': '生データ',
    'sections.wholeFile': 'ファイル全体',
    'sections.noSections': '（セクションなし）',
    'sections.zerofill': 'ゼロ埋め',
    'sections.truncated': 'ファイル内で途切れている',
    'sections.tagCode': 'コード',
    'sections.tagData': 'データ',
    'sections.hint':
      'セクションは実行ファイル内の用途ごとの領域です。__text は機械語、__cstring は文字列、__data は書き込み可能なデータなどを格納します。',

    /* ── ジャンプ ── */
    'jump.title': 'アドレスへジャンプ',
    'jump.hint':
      '指定なしは16進（例: 0x10000C448）、10進は #1234 または 1234d。base+offset（例: main+0x10）、シンボル名、一意のデマングル名、ブックマーク名で移動できます。' +
      '今のセクションは {from} 〜 {to} の範囲です。',
    'jump.group': 'よく使う移動先',
    'jump.sectionStart': 'このセクションの先頭',
    'jump.sectionEnd': 'このセクションの末尾',
    'jump.entry': 'エントリポイント',
    'jump.invalid': '16進アドレス（例: 0x10000C448）、base+offset、シンボル名、またはブックマーク名を入力してください。デマングル名が重複する場合は引数の型も指定してください。',

    /* ── 検索 ── */
    'search.title': '検索',
    'search.kind.asm': '命令テキスト',
    'search.kind.hex': '16進バイト',
    'search.kind.num': '数値',
    'search.kind.addr': 'アドレス',
    'search.kind.text': '文字列',
    'search.ph.asm': '例: str, bl, x19, #0x20',
    'search.ph.hex': '例: FD 7B BF A9 または D1??00',
    'search.ph.num': '100、0x64、-1.5',
    'search.ph.addr': '例: 0x10000C448',
    'search.ph.text': '例: password',
    'search.help.asm': '{region} の中の命令（ニーモニックとオペランド）から探します。',
    'search.help.hex': '{region} 内のバイト列を検索します。「?」は任意の 4 ビット（ワイルドカード）に一致します。',
    'search.help.num': '整数や小数（32・64ビット）をリトルエンディアンで検索します。ARM64では連続する MOVZ・MOVN と MOVK、FMOV の即値も探します。',
    'search.help.addr': '{region} の中のアドレスへ直接移動します。',
    'search.help.text': '{region} の中の文字列（ASCII）から探します。',
    'search.searching': '検索中…',
    'search.searchingN': '検索中… {n} 件',
    'search.none': '{region} には見つかりませんでした。',
    'search.count': '{n} 件見つかりました',
    'search.capped': '（最初の {n} 件で打ち切り）',
    'search.stopped': '検索を止めました。ここまで {n} 件。',
    'search.needQuery': '検索する内容を入力してください。',
    'search.badAddr': 'アドレスとして読めません。',
    'search.badHex': '16進バイトを入力してください（例: FD 7B BF A9）。',
    'search.badNum': '数値として解釈できません。100、0x64、-1.5 などを入力してください。',
    'search.more': 'さらに表示',
    'search.showMore': 'あと {n} 件を表示',
    'search.failed': '検索に失敗しました',

    /* ── 命令の詳細 ── */
    'detail.title': 'この 1 行の意味',
    'detail.what': '概要',
    'detail.pseudo': '式で書くと',
    'detail.detail': '詳細',
    'detail.operands': '部品の意味',
    'detail.bytes': '実際のバイト',
    'detail.bytesHelp':
      'ARM64 の命令は必ず 4 バイト。ファイルには小さい桁が先（リトルエンディアン）で並ぶので、' +
      '{stored} と書かれていても、CPU から見た 1 つの数は {value} です。',
    'detail.binary': '2 進数で見る',
    'detail.where': '場所',
    'detail.whereText': '{region} の中 / ファイル内の位置 {offset} / {row} 行目',
    'detail.terms': '出てきた用語',
    'detail.target': 'ジャンプ先',
    'detail.targetTap': 'タップでそこへ移動します',
    'detail.string': '指している文字列',
    'detail.context': '前後の流れ',
    'detail.actions': 'できること',
    'detail.copyAddress': 'アドレスをコピー',
    'detail.copyHex': '16進をコピー',
    'detail.copyAsm': '命令をコピー',
    'detail.copyAll': '全部コピー',
    'detail.copyExplain': '解説をコピー',
    'detail.selectRows': 'ここから範囲選択',
    'detail.showFunction': 'この関数の要約を見る',
    'detail.findRefs': '参照元',
    'detail.notLoaded': '（読み込み中）',

    /* ── 関数 ── */
    'functions.title': '関数の一覧',
    'functions.none': '関数が見つかりませんでした。',
    'functions.hintNoSymbols':
      'このファイルには関数名のシンボル情報が含まれていません（ストリップ済み）。命令列から関数の開始位置を推定して表示しています。',
    'functions.hintSymbols': 'タップするとそこへ移動します。',
    'functions.search': '名前で絞り込み',
    'functions.summaryTitle': '関数の要約',
    'functions.unnamed': '名前なしの関数',
    'functions.analyzing': '関数を調べています…',

    'fn.range': '範囲',
    'fn.size': '大きさ',
    'fn.instructions': '命令の数',
    'fn.frame': 'スタックの確保量',
    'fn.frameNone': 'スタックを確保していません（とても小さい関数）',
    'fn.savesLr': '戻り先アドレス（lr）を保存しています → 中で別の関数を呼びます',
    'fn.leaf': '戻り先アドレスを保存していない → 他の関数を呼ばない末端の関数です',
    'fn.calls': '呼び出している関数',
    'fn.callsNone': '他の関数は呼んでいません',
    'fn.loops': 'ループ',
    'fn.loopsNone': 'ループはありません（上から下へ一直線）',
    'fn.loopsN': '{n} か所で後方分岐があります（ループの可能性。CFG での確認が必要です）',
    'fn.branches': '条件分岐',
    'fn.branchesN': '{n} か所（if / else のような枝分かれ）',
    'fn.returns': '出口（ret）',
    'fn.memory': 'メモリの読み書き',
    'fn.memoryN': '読み込み {load} 回 / 書き込み {store} 回',
    'fn.args': '受け取っていそうな引数',
    'fn.argsN': '{regs} を読んでいるので、引数は {n} 個くらいありそうです',
    'fn.argsNone': '整数引数レジスタ（x0〜x7）を参照していないため、整数レジスタ引数はなさそうです（v0〜v7 やスタック引数は別途確認）',
    'fn.retval': '戻り値',
    'fn.retvalYes': '終了前に x0 / w0 を更新しているため、戻り値を返している可能性があります（v0 返却や一時利用の場合もあり）',
    'fn.retvalNo': '戻り値は特に設定していません',
    'fn.story': '処理フロー概要',
    'fn.goto': 'この関数の先頭へ移動',

    /* ── 文字列 ── */
    'strings.title': '文字列の一覧',
    'strings.scanning': '文字列を探しています…',
    'strings.none': '読める文字列は見つかりませんでした。',
    'strings.count': '{n} 個の文字列',
    'strings.hint':
      'プログラム内のメッセージ、URL、ファイル名などを一覧表示します。処理内容を把握する手がかりになります。',
    'strings.filter': '内容で絞り込み',
    'strings.capped': '（最初の {n} 個まで）',

    /* ── 構造 ── */
    'struct.title': 'ファイルの構造',
    'struct.hint':
      'ファイルの先頭からの構造を表示します。項目をタップすると該当位置へ移動します。',
    'struct.header': 'ヘッダ（ファイルの基本情報）',
    'struct.headerSub': '32 バイトの構造です。CPU 種別やロードコマンド数などが格納されています。',
    'struct.commands': 'ロードコマンド（OS ローダへの配置・リンク情報）',
    'struct.commandsSub': '{n} 個あります。セグメントのメモリ配置やライブラリ読み込みなどの情報が並びます。',
    'struct.segments': 'セグメント（メモリに配置する領域の単位）',
    'struct.linkedit': 'リンク情報（名前や署名）',
    'struct.field.magic': 'マジックナンバー（形式の識別子）です。0xFEEDFACF は 64 ビット Mach-O を示します。',
    'struct.field.cputype': '対象 CPU アーキテクチャです。0x0100000C は ARM64 を示します。',
    'struct.field.filetype': '実行ファイル種別（アプリ本体・動的ライブラリ等）です。',
    'struct.field.ncmds': 'ロードコマンドの個数です。',
    'struct.field.sizeofcmds': 'すべてのロードコマンドの合計バイト数です。',
    'struct.field.flags': '実行ファイルの動作フラグです。',
    'struct.bytes': '{n} バイト',
    'struct.at': '位置 {offset}',

    /* ── 選択 ── */
    'sel.rows': '{n} 行',
    'sel.hint': 'もう 1 行タップすると、そこまでが選択されます。',
    'sel.copyRows': '{n} 行をコピー',
    'sel.copyAddresses': 'アドレスだけコピー',
    'sel.copyHex': '16進だけコピー',
    'sel.copyAsm': '命令だけコピー',
    'sel.copyExplained': '日本語の解説つきでコピー',
    'sel.selectAll': 'セクション全体を選択',
    'sel.clear': '選択を解除',
    'sel.tooLarge': '選択が大きすぎます',
    'sel.tooLargeText':
      '{n} 行は一度にクリップボードへ入れられません。{max} 行（{size}）までにしてください。',
    'sel.copying': '{n} 行をコピー中…',
    'sel.copyingPct': '{n} 行をコピー中… {pct}%',
    'sel.regionChanged': 'コピー中にセクションが切り替わりました。',

    /* ── 設定 ── */
    'settings.title': '設定',
    'settings.group.explain': '解説の表示',
    'settings.explainOn': '命令の解説を表示',
    'settings.explainOnSub': '選択した命令の解説を表示します。',
    'settings.noteStyle': '説明の書き方',
    'settings.note.ja': '日本語',
    'settings.note.jaSub': 'x0 に x1 + 8 を代入',
    'settings.note.pseudo': '式',
    'settings.note.pseudoSub': 'x0 = x1 + 8',
    'settings.note.both': '両方',
    'settings.note.bothSub': 'x0 = x1 + 8 — 足し算',
    'settings.group.appearance': '見た目',
    'settings.theme.system': '端末に合わせる',
    'settings.theme.light': 'ライト',
    'settings.theme.dark': 'ダーク',
    'settings.textSize': '文字の大きさ',
    'settings.size.s': '小',
    'settings.size.m': '中',
    'settings.size.l': '大',
    'settings.size.xl': '特大',
    'settings.group.hex': '16進の表示',
    'settings.hexSpaced': '区切って表示',
    'settings.hexJoined': 'つなげて表示',
    'settings.group.lang': '言語 / Language',
    'settings.lang.ja': '日本語',
    'settings.lang.en': 'English',
    'settings.group.about': 'このアプリについて',
    'settings.about':
      '解析はブラウザ内（ローカル）で行い、バイナリ本体は外部へ送信・変更しません。AI 機能を使用した場合のみ、回答に必要な解析情報をプロバイダへ送信します。逆アセンブルエンジンには WebAssembly 版 Capstone {version} を使用しています。',
    'settings.resetGuide': '初回ガイドをもう一度見る',

    /* ── ヘルプ / ガイド ── */
    'help.title': '使い方',
    'help.learn': 'ARM64 入門',
    'help.learnSub': '全 10 章です。2 進数の基礎から実バイナリの読解まで学べます。',
    'help.glossary': '用語集',
    'help.glossarySub': 'レジスタや命令などの専門用語を確認できます。',
    'help.tour': 'この画面の使い方',
    'help.sample': 'サンプルを開く',
    'help.sampleSub': '学習用の小さな ARM64 バイナリを生成して開きます。',
    'help.faq': 'よくある質問',

    'guide.title': 'Hex の使い方',
    'guide.skip': 'あとで',
    'guide.start': 'はじめる',

    /* ── 学習 ── */
    'learn.title': '学習コース',
    'learn.progress': '{done} / {total} 章',
    'learn.chapter': '第 {n} 章',
    'learn.read': '読んだ',
    'learn.unread': 'まだ',
    'learn.markRead': '読んだことにする',
    'learn.markUnread': '未読に戻す',
    'learn.tryIt': '試してみる',
    'learn.reset': '進み具合をリセット',

    /* ── 用語集 ── */
    'glossary.title': '用語集',
    'glossary.filter': '用語を探す',
    'glossary.none': '一致する用語が見つかりませんでした。',
    'glossary.related': '関連',

    /* ── エラー・お知らせ ── */
    'err.openTitle': 'ファイルを開けませんでした',
    'err.openText': 'ファイルが壊れているか、途中で切れている可能性があります。元のファイルを入手し直して、もう一度開いてください。',
    'err.emptyTitle': 'ファイルの中身が空です',
    'err.emptyText': '別のファイルを選んでください。',
    'err.engineTitle': '解析エンジンが停止しました',
    'err.engineWasm':
      '逆アセンブルエンジンを読み込めませんでした。\n\ncapstone.js と capstone.wasm を index.html と同じ場所に配置し、http(s) 経由で開いてください（file:// では動作しません）。',
    'err.notReadable':
      'ファイルを読み込めませんでした。iCloud Drive などクラウド上のファイルの場合は、端末にダウンロードしてから再度開いてください。',
    'err.memory':
      'このファイルを解析している途中でブラウザのメモリが足りなくなりました。' +
      '他のタブを閉じてもう一度お試しください。',
    'err.unknown': '予期しないエラーが発生しました。ページを再読み込みして再試行してください。改善しない場合は、別のファイルやブラウザ環境で確認してください。',
    'err.disasmTitle': '逆アセンブル不可',
    'err.arm64Only':
      '{arch} は逆アセンブルに非対応です（対応アーキテクチャは ARM64 / AArch64 のみ）。「16進」タブでバイト列を確認できます。',
    'err.notArm64': '{arch} の命令は表示できません。バイト列を表示しています。',
    'err.nothingTitle': '表示するものがありません',
    'err.nothingText':
      '{name} にはファイル上のデータがありません{zero}。',
    'err.zerofill': '（実行時にゼロで埋められる区画です）',
    'err.outsideTitle': 'ファイル範囲外',
    'err.outsideText': '{addr} はファイル末尾（{size}）を超えています。範囲内のアドレスを指定してください。',
    'err.unmappedTitle': '該当アドレスなし',
    'err.unmappedText':
      '{addr} はいずれのセクションにも含まれていません。\n\nセクションの範囲は {range} です。範囲内のアドレスを指定してください。',
    'err.encryptedTitle': '暗号化済みアプリ',
    'err.encryptedText':
      'この Mach-O は暗号化状態（cryptid = 1）のため、正しい命令として逆アセンブルできません。バイト列は閲覧できますが、コード解析には復号済みのバイナリを開いてください。',
    'err.copyFailed': 'コピーできませんでした。値を長押しして選択してください。',
    'err.openFirst': '先にファイルを開いてください。',
    'err.fileLoading': 'ファイルを読み込み中です。完了してから操作してください。',
    'err.truncatedBannerTitle': 'ファイルが途中で切れているか、一部が破損しています。完全なファイルを開き直してください。',
    'err.warningBannerTitle': 'ファイル解析に関する警告',
    'err.truncatedBannerDetail': 'ヘッダまたはデータが不完全なため、関数やコードの解析結果が欠落する可能性があります。完全なファイルを開き直してください。',
    'err.truncatedNoFunctions': 'ファイルが途中で切れているため、コードや関数を解析できません。完全なファイルを開き直してください。',

    'toast.copied': '{what}をコピーしました',
    'toast.copyAddress': 'アドレス',
    'toast.copyHex': '16進',
    'toast.copyAsm': '命令',
    'toast.copyRow': '行',
    'toast.copyExplain': '解説',
    'toast.jumped': '{name} へ移動しました',

    /* ── 相互参照 ── */
    'xref.title': '参照元',
    'xref.scanning': '探しています…',
    'xref.none': '参照している場所は見つかりませんでした。',
    'xref.count': '{n} か所から参照されています',
    'xref.hint': 'この位置を参照する命令やデータ内のポインタを表示します。',
    'btn.xrefs': '参照元',

    /* ── クイックスタート・サンプル ── */
    'quickstart.title': '{name}',
    'quickstart.dismiss': '閉じる',
    'quickstart.dismissAria': '概要を閉じる',
    'quickstart.startByGoal': 'よく使う調査',
    'quickstart.topClasses': '主なクラス・モジュール',
    'quickstart.frequentFunctions': 'よく呼ばれる関数',
    'sample.aboutTitle': 'サンプルの中身',
    'sample.functionsInside': '入っている関数',

    /* ── 値スライス ── */
    'slice.deobfOverlays': '難読化解除: {n} 件',
    'slice.noDeobfOverlays': '難読化解除なし',
    'slice.budgetCap': '探索上限に到達しました（{visited}/{max} ノード・深さ {depth}/{maxDepth}）。',

    /* ── 疑似C 関数前定義折りたたみ ── */
    'pseudo.preludeShow': '▸ 関数前の定義（{n} 行）を表示',
    'pseudo.preludeHide': '▾ 関数前の定義（{n} 行）をたたむ',
    'pseudo.preludeHint': 'typedef・#pragma・#define・extern などの定義です。コピーやエクスポートには常に含まれます。',
    'pseudo.classicCounts': '{instructions} 命令 → {lines} 行',
    'pseudo.classicCarry': 'result ＝ {reg}（{steps} 段で組み立てている値）',
    'pseudo.preludeFoldClassic': '// 型の定義など {n} 行をたたんでいます（押すと表示。コピーには含まれます）',
    'pseudo.preludeExpandedClassic': '// 型の定義など {n} 行を表示中（押すとたたみます）',

    /* ── L5: 根拠・概要・件数表示 ── */
    'l5.counts.fileSize': 'ファイルサイズ',
    'l5.counts.sliceSize': '選択中スライスのサイズ',
    'l5.counts.executableSize': '実行可能領域の合計サイズ',
    'l5.counts.discoveredFunctions': '関数（自動検出）',
    'l5.counts.symbolTableFunctions': 'シンボル表の関数・名前',
    'l5.counts.callGraphFunctions': '呼び出しグラフの関数ノード',
    'l5.counts.inProgressSuffix': '（解析途中の値）',
  },

  en: {
    /* ── Plugins ── */
    'plugins.title': 'Plugins',
    'plugins.hint': 'Add a JavaScript file to run your own analysis. Run installed plugins from this screen.',
    'plugins.review': 'Review each plugin before running it.\nThe plugin API does not provide network access.',
    'plugins.count': 'Installed plugins ({n})',
    'plugins.empty': 'None yet',
    'plugins.origin': 'Source: {origin}',
    'plugins.run': 'Run',
    'plugins.view': 'View source',
    'plugins.remove': 'Remove',
    'plugins.removed': 'Plugin removed',
    'plugins.file': 'Load from file',
    'plugins.tooLarge': 'The plugin exceeds the 512 KB limit.',
    'plugins.loadError': 'Cannot load plugin',
    'plugins.fileError': 'Could not read the file.',
    'plugins.url': 'Load from URL',
    'plugins.urlHint': 'Enter the HTTPS URL of the plugin’s JavaScript file.',
    'plugins.fetch': 'Fetch',
    'plugins.fetching': 'Fetching…',
    'plugins.urlError': 'Could not load the plugin. Check the URL and your connection.',
    'plugins.example': 'View example',
    'plugins.exampleTitle': 'Writing a plugin',
    'plugins.exampleHint': 'Create a .js file in this format, then choose “Load from file” to install it.',
    'plugins.installExample': 'Install this example',
    'plugins.exampleOrigin': 'Example',
    'plugins.legacyExampleNotice': 'Older bundled sample. Large files may reach the response limit.',
    'plugins.previousExampleNotice': 'Older bundled sample. It does not report the count when only some sizes are known.',
    'plugins.previewCurrentExample': 'Preview current example',
    'plugins.installError': 'Cannot install plugin',
    'plugins.installed': 'Plugin installed',
    'plugins.installFailed': 'Could not install the plugin.',
    'plugins.confirm': 'Review plugin source',
    'plugins.install': 'Install after reviewing all code',
    'plugins.reviewSource': 'Review the full source ({n} characters) before installing.',
    'plugins.added': 'Plugins installed: {n}',
    'plugins.running': 'Running…',
    'plugins.error': 'An error occurred while running the plugin. Check the output below.',
    'plugins.finished': 'Finished.',
    'plugins.outputLabel': 'Plugin output',
    'plugins.outputEntries': 'Output entries: {n}.',
    'plugins.outputScroll': 'Scroll the output area if needed.',
    'plugins.runTimeout': 'The plugin stopped because it exceeded the time limit.',
    'plugins.done': '— Done —',
    'plugins.runFailed': 'Plugin execution failed.',
    'plugins.invalidUrl': 'Enter a valid HTTPS URL.',
    'plugins.httpsOnly': 'Plugin URLs must use https://.',
    'plugins.emptySource': 'The plugin file is empty.',
    'plugins.invalidDefinition': 'Invalid plugin definition format.',
    'plugins.metadataLimit': 'Plugin metadata exceeds the size limit.',
    'plugins.noDefinition': 'No plugin registered. Call hex.plugin({…}) to register one.',
    'plugins.cancelled': 'Cancelled.',
    'plugins.redirect': 'Redirects must use https://.',
    'plugins.unknownSize': 'Stopped loading because the response size could not be checked.',
    'plugins.timeout': 'The request timed out. Check your connection and try again.',
    'plugins.notFound': 'Plugin not found.',
    'plugins.changed': 'The plugin definition differs from the saved copy. Please reload.',
    'plugins.definitionLimit': 'Invalid plugin definitions or more than {max} definitions.',
    'plugins.httpError': 'Request failed (HTTP {status}).',
    'plugins.discoverError': 'Could not load plugin: {error}',
    'plugins.saveError': 'Could not save plugin: {error}',
    'plugins.fetchError': 'Request failed: {error}',
    'plugins.exampleName': 'Largest functions',
    'plugins.exampleDescription': 'List up to 30 functions by byte size among up to the first 256 indexed functions.',
    'plugins.exampleSampleScope': 'Sample limited to the first 256 indexed functions. This is not a whole-file ranking.',
    'plugins.exampleNoFunctions': 'No functions are indexed yet. Open the function index, wait for it to load, then run the sample again.',
    'plugins.examplePartialSizes': 'Sizes are known for {available} of {sampled} sampled functions; showing {shown} of those.',
    'plugins.exampleUnknownSizes': 'Function sizes are unknown in this sample. Showing up to the first 10 functions, not sorted by size.',
    'plugins.instructions': ' instructions',

    /* ── Patches ── */
    'patches.title': 'Patches',
    'patches.hint': 'Rewrite instructions to test changes. The original file is never modified.\nTurn off a patch to exclude it from export and emulation.',
    'patches.here': 'Patch here ({addr})',
    'patches.byAddress': 'Patch by address',
    'patches.chooseAddress': 'Choose address',
    'patches.invalidAddress': 'Invalid address format',
    'patches.addressHint': 'Enter the address of the instruction to patch.',
    'patches.export': 'Export patched file ({activeCount})',
    'patches.count': 'Patches ({total}, {activeCount} enabled)',
    'patches.empty': 'None yet',
    'patches.emptyHint': 'Long-press (or right-click) an instruction and choose Patch.',
    'patches.on': 'On',
    'patches.off': 'Off',
    'patches.disable': 'Disable (keep it)',
    'patches.enable': 'Enable',
    'patches.jump': 'Jump to location',
    'patches.edit': 'Edit patch',
    'patches.undo': 'Undo this patch',
    'patches.undone': 'Undone',
    'patches.enableAll': 'Enable all',
    'patches.disableAll': 'Disable all (test original)',
    'patches.overlaps': 'Patches left off because they overlap another patch: {failed}',
    'patches.save': 'Save patch file',
    'patches.copyOffsets': 'Copy offset list',
    'patches.offsets': 'Offset list',
    'patches.load': 'Load patch file',
    'patches.clear': 'Clear all',
    'patches.confirmClear': 'Clear all patches?',
    'patches.clearWarning': 'Remove all {total} patches? This cannot be undone.',
    'patches.cleared': 'All patches cleared',
    'patches.signing': 'iOS executables are code-signed; a patched binary must be re-signed before it can run on a device.\n(This tool is intended for analysis and experimentation.)',
    'patches.cannotEnable': 'Cannot enable',
    'patches.overlap': 'It overlaps another enabled patch.',
    'patches.disabled': 'Disabled (kept in the list)',
    'patches.enabled': 'Enabled',

    'app.title': 'Hex',
    'app.noFile': 'No file',
    'app.noFileSub': 'Mach-O / ELF / raw binary',
    'nav.history': 'Navigation history',
    'nav.back': 'Go back',
    'nav.forward': 'Go forward',
    'nav.location': 'Current location',
    'nav.workspace': 'Workspace',
    'nav.mode': 'Display mode',
    'nav.actions': 'Current location and actions',
    'btn.forward': 'Forward',
    'btn.open': 'Open',
    'btn.more': '⋯',
    'btn.done': 'Done',
    'btn.ok': 'OK',
    'btn.cancel': 'Cancel',
    'btn.back': 'Back',
    'btn.next': 'Next',
    'btn.prev': 'Previous',
    'btn.go': 'Go',
    'btn.find': 'Find',
    'btn.stop': 'Stop',
    'mode.asm': 'Assembly',
    'mode.hex': 'Hex',
    'btn.investigate': 'Find',
    'btn.overview': 'Auto analysis',
    'btn.tools': 'Analysis',
    'btn.features': 'Features',
    'btn.sections': 'Sections',
    'btn.functions': 'Functions',
    'btn.overflow': 'More',
    'btn.strings': 'Strings',
    'btn.struct': 'Layout',
    'btn.jump': 'Go to',
    'btn.search': 'Search',
    'btn.select': 'Select',
    'btn.explainToggle': 'Explain',
    'btn.learn': 'Learn',
    'btn.help': 'Help',
    'btn.glossary': 'Glossary',
    'btn.settings': 'Settings',
    'btn.openFile': 'Open File…',
    'btn.sample': 'Open sample',
    'btn.all': 'All',
    'btn.copy': 'Copy',
    'btn.clear': 'Clear',

    'empty.title': 'Binary analysis',
    'empty.text': 'Files are analysed on this device only',
    'empty.raw': 'Raw binary',
    'empty.pseudo': 'Pseudo-C (ARM64)',
    'empty.drop': 'You can also drop a file here',
    'empty.firstTime': '',

    'col.address': 'ADDRESS',
    'col.hex': 'HEX',
    'col.instruction': 'INSTRUCTION',
    'col.ascii': 'ASCII',
    'col.meaning': 'MEANING',

    'status.rows': '{n} rows',
    'status.loading': 'Loading…',
    'status.reading': 'Opening {name}',
    'status.analyzing': 'Analysing…',
    'status.elapsed': '{s}s elapsed',
    'status.slowHint': 'Large files take longer.',
    'status.rowOf': '{cur} / {total}',
    'status.data': 'data',
    'status.saveFailed': 'Autosave failed',
    'status.memoRecovery': 'Memo recovery',

    'file.title': 'File',
    'file.group.file': 'FILE',
    'file.name': 'Name',
    'file.size': 'Size',
    'file.format': 'Format',
    'file.group.macho': 'MACH-O',
    'file.type': 'Type',
    'file.cpu': 'CPU',
    'file.cpuSub': 'CPU subtype',
    'file.magic': 'Magic',
    'file.flags': 'Flags',
    'file.platform': 'Platform',
    'file.uuid': 'UUID',
    'file.loadCommands': 'Load commands',
    'file.dylibs': 'Linked libraries',
    'file.codeSignature': 'Code signature',
    'file.present': 'Present',
    'file.none': 'None',
    'file.sliceOffset': 'Slice offset',
    'file.entry': 'Entry point',
    'file.encryption': 'Encryption',
    'file.group.code': 'CODE',
    'file.group.notes': 'NOTES',
    'file.group.symbols': 'SYMBOLS',
    'file.symbolCount': 'Named symbols',
    'file.functionCount': 'Functions',
    'file.rawOnly':
      'No Mach-O header was found, so the whole file is shown as raw bytes. ' +
      'Use “Go to” to move to an offset and the Assembly tab to disassemble it as ARM64.',

    'sections.title': 'Sections',
    'sections.arch': 'ARCHITECTURE',
    'sections.raw': 'RAW',
    'sections.wholeFile': 'Whole file',
    'sections.noSections': '(no sections)',
    'sections.zerofill': 'zero-filled',
    'sections.truncated': 'truncated in file',
    'sections.tagCode': 'code',
    'sections.tagData': 'data',
    'sections.hint':
      'Sections are the labelled areas of an executable: __text is machine code, ' +
      '__cstring holds strings, __data holds writable values.',

    'jump.title': 'Go to Address',
    'jump.hint': 'Bare addresses are hexadecimal (e.g. 0x10000C448); use #1234 or 1234d for decimal. Also accepts base+offset (e.g. main+0x10), symbol names, unique demangled names, or bookmarks. This section covers {from} – {to}.',
    'jump.group': 'JUMP TO',
    'jump.sectionStart': 'Start of section',
    'jump.sectionEnd': 'End of section',
    'jump.entry': 'Entry point',
    'jump.invalid': 'Enter a hex address (e.g. 0x10000C448), base+offset, symbol name, or bookmark. Include parameter types for overloaded names.',

    'search.title': 'Search',
    'search.kind.asm': 'Instruction',
    'search.kind.hex': 'Hex bytes',
    'search.kind.num': 'Number',
    'search.kind.addr': 'Address',
    'search.kind.text': 'Text',
    'search.ph.asm': 'e.g. str, bl, x19, #0x20',
    'search.ph.hex': 'e.g. FD 7B BF A9 or D1??00',
    'search.ph.num': 'e.g. 100, 0x64, -1.5',
    'search.ph.addr': 'e.g. 0x10000C448',
    'search.ph.text': 'e.g. password',
    'search.help.asm': 'Searches mnemonics and operands in {region}.',
    'search.help.hex': 'Searches raw bytes in {region}. “?” matches any nibble.',
    'search.help.num': 'Search little-endian integers and floats (32/64-bit), including consecutive ARM64 MOVZ or MOVN with MOVK, and FMOV immediates.',
    'search.help.addr': 'Jumps straight to an address in {region}.',
    'search.help.text': 'Searches printable ASCII text in {region}.',
    'search.searching': 'Searching…',
    'search.searchingN': 'Searching… {n} matches',
    'search.none': 'No matches in {region}.',
    'search.count': '{n} matches',
    'search.capped': ' (stopped at the first {n})',
    'search.stopped': 'Search stopped. {n} so far.',
    'search.needQuery': 'Enter something to search for.',
    'search.badAddr': 'That is not a valid address.',
    'search.badHex': 'Enter hex bytes such as FD 7B BF A9.',
    'search.badNum': 'Not a number. Try 100, 0x64 or -1.5.',
    'search.more': 'Show more results',
    'search.showMore': 'Show {n} more',
    'search.failed': 'Search failed',

    'detail.title': 'Instruction',
    'detail.what': 'In one line',
    'detail.pseudo': 'As an expression',
    'detail.detail': 'In detail',
    'detail.operands': 'The parts',
    'detail.bytes': 'The bytes',
    'detail.bytesHelp':
      'Every ARM64 instruction is exactly 4 bytes, stored least-significant byte first ' +
      '(little endian), so {stored} on disk is the single value {value} to the CPU.',
    'detail.binary': 'In binary',
    'detail.where': 'Location',
    'detail.whereText': '{region} · file offset {offset} · row {row}',
    'detail.terms': 'Terms used here',
    'detail.target': 'Jumps to',
    'detail.targetTap': 'Tap to go there',
    'detail.string': 'String it points at',
    'detail.context': 'Surrounding code',
    'detail.actions': 'Actions',
    'detail.copyAddress': 'Copy Address',
    'detail.copyHex': 'Copy Hex',
    'detail.copyAsm': 'Copy Assembly',
    'detail.copyAll': 'Copy All',
    'detail.copyExplain': 'Copy Explanation',
    'detail.selectRows': 'Select Rows…',
    'detail.showFunction': 'Summarise this function',
    'detail.findRefs': 'Xrefs',
    'detail.notLoaded': '(loading)',

    'functions.title': 'Functions',
    'functions.none': 'No functions found.',
    'functions.hintNoSymbols':
      'This file has no function names (the symbols were stripped). ' +
      'Function starts below are inferred from the instruction patterns instead.',
    'functions.hintSymbols': 'Tap one to go there.',
    'functions.search': 'Filter by name',
    'functions.summaryTitle': 'Function summary',
    'functions.unnamed': 'unnamed function',
    'functions.analyzing': 'Analysing the function…',

    'fn.range': 'Range',
    'fn.size': 'Size',
    'fn.instructions': 'Instructions',
    'fn.frame': 'Stack reserved',
    'fn.frameNone': 'No stack frame (a very small function)',
    'fn.savesLr': 'Saves the return address (lr) → it calls other functions',
    'fn.leaf': 'Does not save the return address → a leaf function',
    'fn.calls': 'Calls',
    'fn.callsNone': 'Calls nothing',
    'fn.loops': 'Loops',
    'fn.loopsNone': 'No loops — straight through',
    'fn.loopsN': '{n} backward branches → there is a loop',
    'fn.branches': 'Conditional branches',
    'fn.branchesN': '{n} (if / else style forks)',
    'fn.returns': 'Exits (ret)',
    'fn.memory': 'Memory access',
    'fn.memoryN': '{load} loads / {store} stores',
    'fn.args': 'Probable arguments',
    'fn.argsN': 'Reads {regs}, so it probably takes about {n} arguments',
    'fn.argsNone': 'Reads no argument register (x0–x7) — probably takes none',
    'fn.retval': 'Return value',
    'fn.retvalYes': 'Sets x0 / w0 before returning, so it returns a value',
    'fn.retvalNo': 'Does not set a return value',
    'fn.story': 'The shape of it',
    'fn.goto': 'Go to the start of this function',

    'strings.title': 'Strings',
    'strings.scanning': 'Looking for strings…',
    'strings.none': 'No readable strings found.',
    'strings.count': '{n} strings',
    'strings.hint':
      'Messages, URLs and file names live here. They are the fastest way to guess ' +
      'what a program does.',
    'strings.filter': 'Filter',
    'strings.capped': ' (first {n})',

    'struct.title': 'File layout',
    'struct.hint': 'How this file is put together, front to back. Tap to go there.',
    'struct.header': 'Header (the file’s ID card)',
    'struct.headerSub': '32 bytes: which CPU, and how many load commands follow.',
    'struct.commands': 'Load commands (instructions for the OS)',
    'struct.commandsSub': '{n} of them — “map this data to that address”, and so on.',
    'struct.segments': 'Segments (the big blocks mapped into memory)',
    'struct.linkedit': 'Link information (names and signature)',
    'struct.field.magic': 'The marker. 0xFEEDFACF means a 64-bit Mach-O.',
    'struct.field.cputype': 'Which CPU. 0x0100000C is ARM64.',
    'struct.field.filetype': 'An app, or a library.',
    'struct.field.ncmds': 'How many load commands.',
    'struct.field.sizeofcmds': 'Total bytes of all load commands.',
    'struct.field.flags': 'Assorted on/off switches.',
    'struct.bytes': '{n} bytes',
    'struct.at': 'at {offset}',

    'sel.rows': '{n} rows',
    'sel.hint': 'Tap another row to select through it.',
    'sel.copyRows': 'Copy {n} rows',
    'sel.copyAddresses': 'Copy addresses',
    'sel.copyHex': 'Copy hex',
    'sel.copyAsm': 'Copy assembly',
    'sel.copyExplained': 'Copy with explanations',
    'sel.selectAll': 'Select the whole section',
    'sel.clear': 'Clear selection',
    'sel.tooLarge': 'Selection too large',
    'sel.tooLargeText':
      '{n} rows is more than the clipboard will take in one go. Select at most {max} rows ({size}).',
    'sel.copying': 'Copying {n} rows…',
    'sel.copyingPct': 'Copying {n} rows… {pct}%',
    'sel.regionChanged': 'The section changed while copying.',

    'settings.title': 'Settings',
    'settings.group.explain': 'EXPLANATIONS',
    'settings.explainOn': 'Show instruction explanations',
    'settings.explainOnSub': 'Shows an explanation of the selected instruction',
    'settings.noteStyle': 'Style',
    'settings.note.ja': 'Words',
    'settings.note.jaSub': 'add x1 and 8, put it in x0',
    'settings.note.pseudo': 'Expression',
    'settings.note.pseudoSub': 'x0 = x1 + 8',
    'settings.note.both': 'Both',
    'settings.note.bothSub': 'x0 = x1 + 8 — addition',
    'settings.group.appearance': 'APPEARANCE',
    'settings.theme.system': 'System',
    'settings.theme.light': 'Light',
    'settings.theme.dark': 'Dark',
    'settings.textSize': 'Text size',
    'settings.size.s': 'S',
    'settings.size.m': 'M',
    'settings.size.l': 'L',
    'settings.size.xl': 'XL',
    'settings.group.hex': 'HEX',
    'settings.hexSpaced': 'Spaced bytes',
    'settings.hexJoined': 'Joined bytes',
    'settings.group.lang': '言語 / Language',
    'settings.lang.ja': '日本語',
    'settings.lang.en': 'English',
    'settings.group.about': 'ABOUT',
    'settings.about':
      'The file you open is read in this browser only — never modified, never uploaded. ' +
      'Disassembly is Capstone {version} compiled to WebAssembly.',
    'settings.resetGuide': 'Show the welcome guide again',

    'help.title': 'Help',
    'help.learn': 'ARM64 primer',
    'help.learnSub': '10 chapters, from binary numbers to a real app',
    'help.glossary': 'Glossary',
    'help.glossarySub': 'Look up “what is a register?” on the spot',
    'help.tour': 'How this screen works',
    'help.sample': 'Open sample',
    'help.sampleSub': 'Generates and opens a small ARM64 binary',
    'help.faq': 'Common questions',

    'guide.title': 'Getting started',
    'guide.skip': 'Later',
    'guide.start': 'Start',

    'learn.title': 'Course',
    'learn.progress': '{done} / {total} chapters',
    'learn.chapter': 'Chapter {n}',
    'learn.read': 'read',
    'learn.unread': 'unread',
    'learn.markRead': 'Mark as read',
    'learn.markUnread': 'Mark as unread',
    'learn.tryIt': 'Try it',
    'learn.reset': 'Reset progress',

    'glossary.title': 'Glossary',
    'glossary.filter': 'Find a term',
    'glossary.none': 'Nothing matched.',
    'glossary.related': 'Related',

    'err.openTitle': 'Could not open the file',
    'err.openText': 'It may be damaged or incomplete. Get the original file again and open that copy.',
    'err.emptyTitle': 'The file is empty',
    'err.emptyText': 'Choose another file.',
    'err.engineTitle': 'Analysis engine stopped',
    'err.engineWasm':
      'The disassembler engine could not be loaded.\n\n' +
      'capstone.js and capstone.wasm must both sit next to index.html, and the page must ' +
      'be served over http(s) — opening index.html from the file system will not work.',
    'err.notReadable':
      'The file could not be read. If it came from iCloud Drive, open the Files app and download it first.',
    'err.memory':
      'The browser ran out of memory while analysing this file. Close other tabs and try again.',
    'err.unknown': 'Unknown error.',
    'err.disasmTitle': 'Cannot disassemble',
    'err.arm64Only':
      '{arch} cannot be disassembled here. This viewer decodes ARM64 (AArch64) only; ' +
      'the Hex tab still shows the bytes.',
    'err.notArm64': 'Instructions for {arch} cannot be shown. Showing bytes.',
    'err.nothingTitle': 'Nothing to show',
    'err.nothingText': '{name} has no bytes in the file{zero}.',
    'err.zerofill': ' (it is zero-filled at load time)',
    'err.outsideTitle': 'Outside the file',
    'err.outsideText': '{addr} is past the end of this file ({size}).',
    'err.unmappedTitle': 'Address not mapped',
    'err.unmappedText':
      '{addr} is not inside any section of this image.\n\nSections cover {range}.',
    'err.encryptedTitle': 'Encrypted binary',
    'err.encryptedText':
      'This Mach-O still has cryptid = 1, so __TEXT is App Store encrypted. The bytes are shown ' +
      'exactly as stored, but they will not disassemble into meaningful code until the image is decrypted.',
    'err.copyFailed': 'Could not copy. Long-press the value to select it.',
    'err.openFirst': 'Open a file first.',
    'err.fileLoading': 'Loading file. Please wait until it finishes.',
    'err.truncatedBannerTitle': 'This file appears truncated or partially damaged',
    'err.warningBannerTitle': 'File analysis warnings',
    'err.truncatedBannerDetail': 'Because the header or payload is incomplete, functions and disassembly may be missing. Re-open the complete file.',
    'err.truncatedNoFunctions': 'This file is truncated, so code and functions cannot be analyzed. Please re-open the complete file.',

    'toast.copied': '{what} — copied',
    'toast.copyAddress': 'Address',
    'toast.copyHex': 'Bytes',
    'toast.copyAsm': 'Instruction',
    'toast.copyRow': 'Row',
    'toast.copyExplain': 'Explanation',
    'toast.jumped': 'Moved to {name}',

    'xref.title': 'Xrefs',
    'xref.scanning': 'Looking…',
    'xref.none': 'No reference to it was found.',
    'xref.count': 'Referenced from {n} places',
    'xref.hint': 'Instructions and data pointers that reference this location.',
    'btn.xrefs': 'Xrefs',

    'quickstart.title': '{name}',
    'quickstart.dismiss': 'Dismiss',
    'quickstart.dismissAria': 'Dismiss overview',
    'quickstart.startByGoal': 'Common searches',
    'quickstart.topClasses': 'Top classes & modules',
    'quickstart.frequentFunctions': 'Frequently called functions',
    'sample.aboutTitle': 'About the sample',
    'sample.functionsInside': 'Functions inside',

    'slice.deobfOverlays': 'Deobf overlays: {n}',
    'slice.noDeobfOverlays': 'No deobf overlays',
    'slice.budgetCap': 'Budget cap reached ({visited}/{max} nodes, depth {depth}/{maxDepth})',

    'pseudo.preludeShow': '▸ Show preamble definitions ({n} lines)',
    'pseudo.preludeHide': '▾ Hide preamble definitions ({n} lines)',
    'pseudo.preludeHint': 'Includes typedef, #pragma, #define, and extern definitions. Always included in Copy and Export.',
    'pseudo.classicCounts': 'Instructions: {instructions} → pseudocode lines: {lines}',
    'pseudo.classicCarry': 'Result: {reg} (steps used to build the value: {steps})',
    'pseudo.preludeFoldClassic': '// {n} preamble definition lines folded (tap to show; always included in Copy)',
    'pseudo.preludeExpandedClassic': '// Showing {n} preamble definition lines (tap to fold)',

    'l5.counts.fileSize': 'File size',
    'l5.counts.sliceSize': 'Selected slice size',
    'l5.counts.executableSize': 'Executable regions total size',
    'l5.counts.discoveredFunctions': 'Functions (auto-detected)',
    'l5.counts.symbolTableFunctions': 'Symbol table entries',
    'l5.counts.callGraphFunctions': 'Call-graph function nodes',
    'l5.counts.inProgressSuffix': ' (in progress)',
  },
};

let current = 'ja';

function normalizeLang(l) {
  if (typeof l !== 'string') return null;
  const trimmed = l.trim().toLowerCase();
  if (!trimmed) return null;
  if (Object.hasOwn(STRINGS, trimmed)) return trimmed;
  const base = trimmed.split(/[-_]/)[0];
  if (Object.hasOwn(STRINGS, base)) return base;
  return null;
}

export function setLang(l) {
  current = normalizeLang(l) || 'ja';
  const root = uiRoot();
  if (root) {
    root.setAttribute?.('lang', current);
    if ('lang' in root && root.lang !== current) {
      try { root.lang = current; } catch { /* read-only in custom mocks */ }
    }
  }
}

export function lang() { return current; }
export function isJa() { return current === 'ja'; }

/** 既定の言語を端末の設定から推測する（日本語以外は英語）。 */
export function detectLang() {
  const nav = typeof navigator !== 'undefined' ? navigator : null;
  const list = (nav?.languages && nav.languages.length)
    ? nav.languages : [nav?.language || 'en'];
  for (const l of list) {
    // T9-P2-6: "jam" and "enm" are unrelated to the supported ja/en tags.
    const supported = normalizeLang(l);
    if (supported) return supported;
  }
  return 'en';
}

/** t('key', {n: 3}) → '3 行' */
export function t(key, vars) {
  const table = Object.hasOwn(STRINGS, current) ? STRINGS[current] : STRINGS.en;
  let s = typeof key === 'string' && Object.hasOwn(table, key) ? table[key] : null;
  // REG-TOOLS-I18N: a missing Japanese label uses English before exposing its key.
  // See tests/ux-arch-symmetry-and-i18n.test.mjs for the catalog check.
  if (s == null && typeof key === 'string' && Object.hasOwn(STRINGS.en, key)) s = STRINGS.en[key];
  if (s == null) return key;
  if (!vars) return s;
  return s.replace(/\{(\w+)\}/g, (m, name) => (Object.hasOwn(vars, name) && vars[name] != null ? String(vars[name]) : m));
}

/** 言語に応じて片方を返す小道具。長文をテーブルに入れたくないときに使う。 */
export function pick(ja, en) { return current === 'ja' ? ja : (en == null ? ja : en); }

// #10247: both startup banners and File Info use these translations.
// A separate static import brought startup to 200 modules, over the
// limit in tests/issue-2622-startup-module-graph.mjs.
/** バナー用の短い言い換え。知っている形だけ訳し、知らないものは原文のまま出す。
 * @param {unknown} message
 */
function translateKnownWarning(message) {
  const m = String(message || '');
  if (/^対応していない実行ファイル形式です/.test(m)) {
    const detail = /（([^）]+)）/.exec(m)?.[1] || '';
    const enDetail = detail.replace(/を判定できませんでした$/, '').trim();
    return pick(
      m,
      enDetail
        ? `Unsupported executable format (could not detect ${enDetail}).`
        : 'Unsupported executable format.',
    );
  }
  return m;
}

/** @param {unknown} message @param {boolean} [summary] */
export function plainWarningText(message, summary = false) {
  const m = String(message || '');
  const sig = /^code signature structure is (\w+); validity remains unknown$/.exec(m);
  if (sig && summary) return pick('署名は未確認', 'Signature unverified');
  if (sig) return pick(`コード署名は一部のみ読み取れました（${sig[1]}）。署名の正当性は未確認ですが、解析は続行できます。`, m);
  if (/^chained-fixups: chained import table is incomplete/.test(m)) {
    if (summary) return pick('外部関数名は一部のみ', 'Partial imports');
    return pick('外部関数の解決テーブル（chained-fixups）が一部欠落しています。一部の外部関数名が正しく表示されない場合がありますが、解析は続行できます。', m);
  }
  // REG-DEVICE-WARNING: macho-dyld marks binding-site coverage incomplete
  // for every chained-fixups failure, including unsupported pointer formats.
  if (/^chained-fixups: /.test(m) || /^segment \d+ uses unsupported pointer format \d+$/.test(m)) {
    if (summary) return pick('ポインタ補正は一部のみ', 'Partial fixups');
    if (/shared metadata budget/.test(m)) {
      return pick('解析上限に達したため、データ内のポインタ一覧（chained-fixups）は一部のみ取得しました。',
        'Analysis limit reached while reading chained-fixups. Some pointers were not processed.');
    }
  }
  // REG-UNWIND-TEXT (tests/answer-patch-site.test.mjs): YWP showed this in English.
  const unwind = /^compact unwind: (?:page (\d+) (?:produced|first)|(.+))/.exec(m);
  if (unwind) {
    if (summary) return pick('関数の範囲は一部のみ', 'Partial function ranges');
    const where = unwind[1] ? `ページ ${unwind[1]} に正しくない項目があります` : unwind[2];
    return pick(`関数の範囲表（compact unwind）を完全には読み取れませんでした（${where}）。一部の関数の範囲が分からない場合がありますが、解析は続行できます。`, m);
  }
  const segment = /^(?:chained-fixups: )?segment (\d+) uses unsupported pointer format (\d+)$/.exec(m);
  if (segment && !summary) return pick(`セグメント ${segment[1]} のポインタ形式 ${segment[2]} には対応していません。ポインタ補正は一部のみです。`, m);
  if (m === 'Mach-O symbol table is truncated' && !summary) return pick('Mach-O のシンボル表は末尾が欠けています。', m);
  const partial = /^(?:chained-fixups: )?chained pointer format (\d+) is not supported; binding sites are partial$/.exec(m);
  if (partial) return summary ? pick('ポインタ補正は一部のみ', 'Partial fixups') : pick(`ポインタ形式 ${partial[1]} には対応していません。一部の参照先は未解決です。`, m);
  const missingIndirectSymbol = /^Mach-O indirect symbol index (\d+) has no usable LC_SYMTAB record$/.exec(m);
  if (missingIndirectSymbol && !summary) {
    return pick(`Mach-O の間接シンボル（インデックス ${missingIndirectSymbol[1]}）に対応する有効な LC_SYMTAB エントリがありません。`, m);
  }
  const nameless = /^Mach-O has (\d+) indirect symbol entries without a usable LC_SYMTAB record$/.exec(m);
  if (nameless && !summary) {
    return pick(`Mach-O の間接シンボル ${Number(nameless[1]).toLocaleString()} 件に対応する有効な LC_SYMTAB エントリがありません。`, m);
  }
  const initializer = /^Ignored Mach-O initializer offset at (0x[0-9a-f]+) \(raw 0x[0-9a-f]+\): (.+)$/.exec(m);
  if (initializer && !summary) {
    return pick(`起動時に呼ばれる関数の登録（${initializer[1]}）は、指す先が使えないため読み飛ばしました（${initializer[2]}）。`, m);
  }
  if (summary && /^対応していない実行ファイル形式です/.test(m)) return pick('形式不明', 'Unknown format');
  if (summary) return '';
  return translateKnownWarning(m);
}

/** What a known warning changes for the reader, in one short sentence.
 * @param {unknown} message
 */
export function warningEffectText(message) {
  const m = String(message || '');
  if (/^compact unwind: /.test(m)) return pick('一覧に漏れがあり得ます。', 'Some functions may be missing from the list.');
  if (/^chained-fixups: chained import table is incomplete/.test(m)) return pick('名前のない外部関数があります。', 'Some external functions have no name.');
  if (plainWarningText(m, true) === pick('ポインタ補正は一部のみ', 'Partial fixups')) return pick('参照に漏れがあり得ます。', 'Some references may lead nowhere.');
  return '';
}

/**
 * REG-WARNING-WALL (tests/ux-arch-symmetry-and-i18n.test.mjs): bainary-test
 * reports 193 skipped initializers that differ only in their address, and the
 * banner joined them into one paragraph. One line per kind, with its first
 * place and how many more there are. Only fields that are known to be
 * source locations in a specific diagnostic format are ignored. Section names
 * and arbitrary reason text may contain "at 0x…" or "raw 0x…" themselves.
 * @param {unknown[]} messages
 */
export function groupedWarningTexts(messages) {
  const groups = new Map();
  for (const message of messages) {
    const m = String(message || '');
    const location = /^(Ignored Mach-O (?:initializer offset|(?:constructor|terminator|TLV initializer) pointer) at )0x[0-9a-f]+ \(raw 0x[0-9a-f]+\): (.+)$/.exec(m)
      || /^(Ignored Mach-O interpose tuple at )0x[0-9a-f]+: (.+)$/.exec(m)
      || /^(\.eh_frame: (?:CIE|FDE) at )0x[0-9a-f]+ rejected: (.+)$/.exec(m);
    // Keep unknown warning strings and the entire reason of known warnings
    // distinct. Tag the keys to avoid collisions with literal diagnostics.
    const kind = JSON.stringify(location ? ['location', location[1], location[2]] : ['literal', m]);
    const group = groups.get(kind);
    if (group) group.count++;
    else groups.set(kind, { first:plainWarningText(m), count:1 });
  }
  return [...groups.values()].map(({ first, count }) => count === 1 ? first
    : first + pick(` 同じ内容がほかに ${(count - 1).toLocaleString()} 件あります。`, ` (${(count - 1).toLocaleString()} more like this)`));
}

/** 読み込み時の注意（英語の技術文）を、ふつうの言葉にする。分からないものは原文を残す。
 * @param {unknown} message
 */
export function friendlyWarning(message) {
  const m = String(message || '');
  const sig = /^code signature structure is (\w+); validity remains unknown$/.exec(m);
  if (sig) {
    return pick(
      `コード署名の構造は一部のみ読み取れました（${sig[1]}）。署名の正当性は未確認ですが、解析は続行できます。`,
      `The code signature is only partly readable (${sig[1]}). Its validity was not checked. Analysis continues.`,
    );
  }
  if (!m) return m;
  const localized = plainWarningText(m);
  return pick(`ファイルの一部に注意点があります（解析は続行できます）: ${localized}`, `Note about this file (analysis continues): ${localized}`);
}
