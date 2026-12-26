/*
 * 表示言語。既定は日本語。
 *
 * このアプリは「アセンブリを触ったことがない人」が読むことを前提にしているので、
 * 日本語が第一言語で、英語は補助。t('key', {変数}) で文字列を取り出す。
 */

import { uiRoot } from './ui-root.js';

const STRINGS = {
  ja: {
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
    'empty.text': '解析はブラウザ内（ローカル）で行い、バイナリ本体は外部に送信しません。AI に質問したときだけ、回答に必要な解析情報を送信します。',
    'empty.raw': '生バイナリ',
    'empty.pseudo': '疑似C（ARM64）',
    'empty.drop': 'ファイルをここにドロップして開きます。',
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
    'status.reading': '{name} を読み込み中…',
    'status.analyzing': '解析中…',
    'status.elapsed': '{s} 秒経過',
    'status.slowHint': '大きなファイルは読み込みに時間がかかる場合があります。',
    'status.rowOf': '{cur} / {total}',
    'status.data': 'データ',
    'status.saveFailed': '自動保存に失敗',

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
      '16進アドレス（例: 0x10000C448）、base+offset（例: main+0x10）、シンボル名、またはブックマーク名で移動できます。' +
      '今のセクションは {from} 〜 {to} の範囲です。',
    'jump.group': 'よく使う移動先',
    'jump.sectionStart': 'このセクションの先頭',
    'jump.sectionEnd': 'このセクションの末尾',
    'jump.entry': 'エントリポイント',
    'jump.invalid': '16進アドレス（例: 0x10000C448）、base+offset、シンボル名、またはブックマーク名を入力してください。',

    /* ── 検索 ── */
    'search.title': '検索',
    'search.kind.asm': '命令テキスト',
    'search.kind.hex': '16進バイト',
    'search.kind.num': '数値',
    'search.kind.addr': 'アドレス',
    'search.kind.text': '文字列',
    'search.ph.asm': '例: str, bl, x19, #0x20',
    'search.ph.hex': '例: FD 7B BF A9 または D1??00',
    'search.ph.num': '100 または 0x64',
    'search.ph.addr': '例: 0x10000C448',
    'search.ph.text': '例: password',
    'search.help.asm': '{region} の中の命令（ニーモニックとオペランド）から探します。',
    'search.help.hex': '{region} 内のバイト列を検索します。「?」は任意の 4 ビット（ワイルドカード）に一致します。',
    'search.help.num': '指定した数値がバイナリ内に格納されている箇所を検索します（リトルエンディアン変換は自動で行います）。',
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
    'search.badNum': '数値として解釈できません。100 や 0x64 の形式で入力してください。',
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
    'functions.hintSymbols': '{n} 個の関数が見つかりました。タップするとそこへ移動します。',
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
    'err.openTitle': 'このファイルを開けませんでした。ファイル形式や破損の有無を確認して再試行してください。',
    'err.emptyTitle': '中身が空です',
    'err.emptyText': 'ファイルが空（0 バイト）のため解析できません。別のファイルを選択してください。',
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
    'err.notArm64': '{arch} は ARM64 ではないため、逆アセンブルせずバイト列のみ表示しています。',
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
    'xref.none': 'このセクションの中には見つかりませんでした。',
    'xref.count': '{n} か所から参照されています',
    'xref.hint': 'この位置への分岐やアドレス参照を行っている命令の一覧です。',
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
    'empty.text': 'Files are cached on this device and never uploaded.',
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
    'status.reading': 'Reading {name}…',
    'status.analyzing': 'Analysing…',
    'status.elapsed': '{s}s elapsed',
    'status.slowHint': 'Large files take a little longer',
    'status.rowOf': '{cur} / {total}',
    'status.data': 'data',
    'status.saveFailed': 'Autosave failed',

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
    'jump.hint': 'Accepts hex addresses (0x10000C448), base+offset (e.g. main+0x10), symbol names, or bookmarks. This section covers {from} – {to}.',
    'jump.group': 'JUMP TO',
    'jump.sectionStart': 'Start of section',
    'jump.sectionEnd': 'End of section',
    'jump.entry': 'Entry point',
    'jump.invalid': 'Enter a hex address (e.g. 0x10000C448), base+offset, symbol name, or bookmark.',

    'search.title': 'Search',
    'search.kind.asm': 'Instruction',
    'search.kind.hex': 'Hex bytes',
    'search.kind.num': 'Number',
    'search.kind.addr': 'Address',
    'search.kind.text': 'Text',
    'search.ph.asm': 'e.g. str, bl, x19, #0x20',
    'search.ph.hex': 'e.g. FD 7B BF A9 or D1??00',
    'search.ph.num': 'e.g. 100 or 0x64',
    'search.ph.addr': 'e.g. 0x10000C448',
    'search.ph.text': 'e.g. password',
    'search.help.asm': 'Searches mnemonics and operands in {region}.',
    'search.help.hex': 'Searches raw bytes in {region}. “?” matches any nibble.',
    'search.help.num': 'Finds where that number is stored. Byte order (little-endian) is handled for you.',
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
    'search.badNum': 'Not a number. Try 100 or 0x64.',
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
    'functions.hintSymbols': '{n} functions. Tap one to go there.',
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

    'err.openTitle': 'Could not open this file',
    'err.emptyTitle': 'Empty file',
    'err.emptyText': 'This file contains no data.',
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
    'err.notArm64': '{arch} is not ARM64 — showing bytes only.',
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
    'xref.none': 'Nothing in this section refers to it.',
    'xref.count': 'Referenced from {n} places',
    'xref.hint': 'Instructions that branch here, or that build this address.',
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
    if (/^ja/i.test(l)) return 'ja';
    if (/^en/i.test(l)) return 'en';
  }
  return 'en';
}

/** t('key', {n: 3}) → '3 行' */
export function t(key, vars) {
  const table = Object.hasOwn(STRINGS, current) ? STRINGS[current] : STRINGS.ja;
  let s = typeof key === 'string' && Object.hasOwn(table, key) ? table[key] : null;
  if (s == null && typeof key === 'string' && Object.hasOwn(STRINGS.ja, key)) s = STRINGS.ja[key];
  if (s == null) return key;
  if (!vars) return s;
  return s.replace(/\{(\w+)\}/g, (m, name) => (Object.hasOwn(vars, name) && vars[name] != null ? String(vars[name]) : m));
}

/** 言語に応じて片方を返す小道具。長文をテーブルに入れたくないときに使う。 */
export function pick(ja, en) { return current === 'ja' ? ja : (en == null ? ja : en); }
