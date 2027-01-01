import { NAV_ACTIONS, NAV_KEYS, navActionKeys, readNavBindings, changeNavBinding, saveNavigationBinding } from './navigation-keys.js';
import { alertDialog, reportAppearanceSave } from '../ui.js';
import {
  h, uiButton, screen, card, listRow, sectionTitle, emptyState, bindIndexSearch, noteButton,
} from './primitives.js';
import { icon } from './icons.js';
import { rowGroup, controlRow, actionRow, rowWords } from './setting-rows.js';
import { pick, lang } from '../i18n.js';
import { plainInstructionStyleHint } from '../viewer/architecture-presentation.js';
import { CHAPTERS, codeLines, loadProgress, chapterById } from '../learn.js';
import { persistLessonProgress } from './lesson-progress.js';
import { GLOSSARY, searchGlossary } from '../glossary.js';
import { toast } from '../ui.js';
import { appVersionText } from './app-version.js';
import { layoutProfileGroups } from './layout-profile-card.js';

function list() { return h('div', 'ui-list'); }

function radioGroup(label, id, cls = 'ui-list') {
  const root = h('div', cls);
  root.dataset.settingGroup = id;
  root.setAttribute('role', 'radiogroup');
  root.setAttribute('aria-label', label);
  root.addEventListener('keydown', (event) => {
    const options = [...root.querySelectorAll('[role="radio"]')];
    const current = options.indexOf(document.activeElement);
    if (current < 0) return;
    let target;
    if (event.key === 'Home') target = 0;
    else if (event.key === 'End') target = options.length - 1;
    else if (['ArrowRight', 'ArrowDown'].includes(event.key)) target = (current + 1) % options.length;
    else if (['ArrowLeft', 'ArrowUp'].includes(event.key)) target = (current + options.length - 1) % options.length;
    else return;
    event.preventDefault();
    options[target].click();
    // REG-JAN01-R27 (general-settings-reliability.browser): Home on
    // English replaces Settings; focus the newly selected radio before the
    // route host's deferred announcement can take it. No later focus steal.
    document.querySelector(`[data-setting-group="${id}"] [aria-checked="true"]`)?.focus({ preventScroll: true });
  });
  return root;
}

/* One setting on one line: its name, and its choices as a segmented radio group. */
function settingRow(label, id, options, selected, onSelect) {
  const group = radioGroup(label, id, 'ui-segment');
  for (const [key, title, ariaLabel] of options) {
    const option = uiButton(title, { cls: 'ui-segment-option', ariaLabel, onClick: () => onSelect(key) });
    option.setAttribute('role', 'radio');
    option.setAttribute('aria-checked', String(key === selected));
    option.tabIndex = key === selected ? 0 : -1;
    group.append(option);
  }
  return controlRow(label, group);
}

// A queued storage write can finish after Settings has rebuilt its controls.
// Notify mounted Settings and Help shortcut cards without a global listener or full rerender.
// REG-JAN01-R39 (general-settings-reliability.browser): a delayed lock may
// resolve after Help opens; its shortcuts must reflect the committed binding.
function notifyNavigationKeySettings(app, actionId, outcome) {
  for (const root of document.querySelectorAll('.ui-navigation-key-settings, .ui-shortcuts-card')) {
    root.dispatchEvent(new CustomEvent('hex:nav-key-save', {
      detail: { app, actionId, outcome },
    }));
  }
}

/** What is on the key cap of a choice: its keys, or that there is none. */
function keyCaps(action, value) {
  if (value === 'off') return [];
  return (value === 'default' ? action.keys : [value]).map(key => key.toUpperCase());
}

function navigationKeySettings(app) {
  const saveFailed = () => pick('キー設定を保存できませんでした。変更前の割り当てを使用します。',
    'Could not save shortcuts. Your previous bindings are still in use.');
  const status = h('p', 'ui-rows-note');
  status.setAttribute('role', 'status');
  const fields = new Map();
  const refresh = () => {
    const bindings = readNavBindings(app.prefs?.navigationKeys);
    for (const [id, { field, caps, action }] of fields) {
      field.value = bindings[id] || 'default';
      const keys = keyCaps(action, field.value);
      caps.replaceChildren(...(keys.length ? keys.map(key => h('kbd', null, key)) : [h('span', 'ui-row-value', pick('なし', 'None'))]));
      for (const option of field.children) {
        option.disabled = NAV_KEYS.includes(option.value)
          && !changeNavBinding(bindings, id, option.value);
      }
    }
  };
  const rows = NAV_ACTIONS.map(action => {
    const field = document.createElement('select');
    field.dataset.navKey = action.id;
    field.setAttribute('aria-label', pick(action.ja, action.en));
    const defaults = keyCaps(action, 'default').join(' / ') || pick('なし', 'None');
    for (const [value, text] of [['default', pick(`${defaults}（既定）`, `${defaults} (default)`)],
      ['off', pick('無効', 'Off')], ...NAV_KEYS.map(k => [k, k.toUpperCase()])]) {
      const option = h('option', null, text);
      option.value = value;
      field.append(option);
    }
    // The keys are drawn as keys; the menu that changes them lies over them.
    const caps = h('span', 'ui-key-caps');
    caps.setAttribute('aria-hidden', 'true');
    const control = h('span', 'ui-key-control');
    control.append(caps, icon('forward', { size: 16, cls: 'ui-icon ui-row-chevron' }) || '', field);
    fields.set(action.id, { field, caps, action });
    field.addEventListener('change', async () => {
      const outcome = await saveNavigationBinding(app.prefs, action.id, field.value);
      notifyNavigationKeySettings(app, action.id, outcome);
    });
    return controlRow(pick(action.ja, action.en), control, { cls: 'ui-key-row' });
  });
  const section = rowGroup(pick('ショートカット', 'Shortcuts'), [...rows,
    actionRow(pick('キーを既定に戻す', 'Restore default keys'), async () => {
      const outcome = await saveNavigationBinding(app.prefs, null);
      notifyNavigationKeySettings(app, null, outcome);
    }, { cls: 'is-link' })], { cls: 'ui-navigation-key-settings' });
  section.querySelector('.ui-rows-title')?.append(noteButton(pick(
    'キーだけのショートカットは、文字の入力中や、ボタンなどを選んでいる間は動きません。Ctrl/Cmd+K の検索はいつでも使えます。',
    'Single-key shortcuts do not run while you type or while a control such as a button has focus. Ctrl/Cmd+K always opens search.',
  )));
  section.append(status);
  section.addEventListener('hex:nav-key-save', ({ detail }) => {
    if (detail.app !== app) return;
    refresh();
    if (detail.outcome === 'failed') status.textContent = saveFailed();
    else if (detail.outcome === 'unavailable') {
      status.textContent = pick('このキーは使用できません。', 'That key is unavailable.');
    } else if (detail.actionId === null) {
      status.textContent = pick('キーを既定に戻しました。', 'Default keys restored.');
    } else {
      const entry = fields.get(detail.actionId);
      if (entry) status.textContent = pick(entry.action.ja, entry.action.en) + ': ' + entry.field.selectedOptions[0].textContent;
    }
  });
  refresh();
  return section;
}

/** Three lines of code in the chosen theme, size, spacing and explanations. */
function codePreview(app, plainOnly) {
  const root = h('div', 'ui-code-preview');
  root.setAttribute('role', 'img');
  root.setAttribute('aria-label', pick('コードの見え方', 'How code looks'));
  const style = plainOnly ? 'ja' : app.prefs.noteStyle || 'ja';
  const joined = !!app.store.get('hexJoined');
  for (const [address, bytes, mnemonic, operands, plain, pseudo] of [
    ['0x100000490', 'FF 83 00 D1', 'sub', 'sp, sp, #32', pick('32 バイトの作業場所を取る', 'Reserve 32 bytes of stack'), 'sp -= 32'],
    ['0x100000494', '08 00 40 B9', 'ldr', 'w8, [x0]', pick('x0 が指す値を読む', 'Read the value x0 points to'), 'w8 = *x0'],
    ['0x100000498', '08 01 01 4B', 'sub', 'w8, w8, w1', pick('w8 から w1 を引く', 'Subtract w1 from w8'), 'w8 -= w1'],
  ]) {
    const line = h('div', 'ui-code-preview-line');
    line.append(h('span', 'ui-preview-addr', address), h('span', 'ui-preview-bytes', joined ? bytes.replaceAll(' ', '') : bytes),
      h('span', 'ui-preview-mn', mnemonic), h('span', 'ui-preview-ops', operands));
    if (app.prefs.explain) line.append(h('span', 'ui-preview-note', style === 'ja' ? plain : style === 'pseudo' ? pseudo : `${pseudo}  ${plain}`));
    root.append(line);
  }
  return root;
}

function renderSettings(app, router) {
  const s = screen(pick('設定', 'Settings'), { id: 'settings' });
  let onboardingPending = false;
  // REG-JAN01-R07 (general-settings-reliability.browser): an independent
  // appearance change must not discard an unsubmitted preset name.
  const captureLayoutDraft = () => {
    const input = s.body.querySelector('.ui-layout-name');
    return input ? { value: input.value, start: input.selectionStart, end: input.selectionEnd } : null;
  };
  const restoreLayoutDraft = (body, draft) => {
    const input = body?.querySelector('.ui-layout-name');
    if (input && draft) {
      input.value = draft.value;
      if (draft.start != null && draft.end != null) input.setSelectionRange(draft.start, draft.end);
    }
  };

  const render = (selectedLayout = '') => {
    const layoutDraft = captureLayoutDraft();
    const focusedGroup = document.activeElement?.closest('[data-setting-group]')?.dataset.settingGroup;
    const focusedToggle = document.activeElement?.matches('.ui-choice-row.toggle');
    s.body.replaceChildren();
    const styleHint = plainInstructionStyleHint(app.store.get('architecture') || app.store.get('capability')?.architecture);

    s.body.append(rowGroup(pick('表示', 'Appearance'), [
      settingRow(pick('テーマ', 'Theme'), 'theme', [
        ['system', pick('自動', 'Auto'), pick('端末に合わせる', 'Follow system')],
        ['light', pick('ライト', 'Light')],
        ['dark', pick('ダーク', 'Dark')],
      ], app.store.get('theme') || app.prefs.theme || 'system', (key) => { reportAppearanceSave(app.setTheme(key)); render(); }),
      settingRow(pick('文字サイズ', 'Text size'), 'text-size', [
        ['s', 'S'], ['m', 'M'], ['l', 'L'], ['xl', 'XL'],
      ], app.prefs.textSize || 'm', (key) => { reportAppearanceSave(app.setTextSize(key)); render(); }),
      settingRow(pick('言語', 'Language'), 'language', [
        ['ja', '日本語'], ['en', 'English'],
      ], app.prefs?.lang || lang() || 'ja', (key) => {
        const layoutDraft = captureLayoutDraft();
        reportAppearanceSave(app.setLanguage(key));
        router.navigate('/settings?lang=' + key, { replace: true });
        if (router.current?.route?.id === 'settings') restoreLayoutDraft(document.querySelector('.ui-screen[data-screen="settings"]'), layoutDraft);
      }),
    ]));

    const explain = h('button', 'ui-row ui-switch-row ui-choice-row toggle');
    explain.type = 'button';
    explain.setAttribute('aria-pressed', String(!!app.prefs.explain));
    explain.append(rowWords(pick('命令の解説を表示', 'Explain each instruction'), app.prefs.explain ? styleHint : ''), h('span', 'ui-switch'));
    explain.addEventListener('click', () => { reportAppearanceSave(app.setExplain(!app.prefs.explain)); render(); });
    s.body.append(rowGroup(pick('コード', 'Code'), [
      codePreview(app, !!styleHint),
      explain,
      app.prefs.explain && !styleHint && settingRow(pick('解説の形式', 'Explanation style'), 'note-style', [
        ['ja', pick('文章', 'Plain')],
        ['pseudo', pick('疑似C', 'Pseudocode')],
        ['both', pick('両方', 'Both')],
      ], app.prefs.noteStyle || 'ja', (key) => { reportAppearanceSave(app.setNoteStyle(key)); render(); }),
      settingRow(pick('16進の区切り', 'Hex spacing'), 'hex-spacing', [
        ['spaced', 'F6 57 BD', pick('1バイトずつ空ける', 'Space-separated bytes')],
        ['joined', 'F657BD', pick('続けて表示', 'Joined bytes')],
      ], app.store.get('hexJoined') ? 'joined' : 'spaced', (key) => { reportAppearanceSave(app.setHexJoined(key === 'joined')); render(); }),
    ]));

    // The press that closes the panel must not open it again.
    let viewWasOpen = false;
    const view = actionRow(pick('一覧の表示', 'List view'), async () => {
      if (viewWasOpen) { viewWasOpen = false; return; }
      try {
        const { toggleIndexView } = await import('./index-view-options.js');
        if (view.isConnected) toggleIndexView(app, view, { chooseScope: true });
      } catch { toast(pick('表示の設定を開けませんでした。', 'Could not open the view options.')); }
    }, { hint: pick('行の高さ、列、並び順', 'Row height, columns and order'), opens: true, cls: 'ui-open-index-view' });
    view.addEventListener('pointerdown', () => { viewWasOpen = view.getAttribute('aria-expanded') === 'true'; });
    view.setAttribute('aria-haspopup', 'dialog');
    view.setAttribute('aria-expanded', 'false');
    s.body.append(rowGroup(pick('索引', 'Explorer'), [view]),
      ...layoutProfileGroups(app, render, selectedLayout), navigationKeySettings(app));

    const version = actionRow('Hex', () => alertDialog(pick('アプリ情報', 'App information'), [
      'Hex',
      'Capstone ' + (app.capstoneVersion || '5'),
      pick('バイナリの解析はこの端末内で行います。AIへの質問は外部サービスを使用します。',
        'Binary analysis runs on this device. AI questions use an external service.'),
    ].join('\n')), { opens: true, cls: 'ui-about-version' });
    version.insertBefore(h('span', 'ui-row-value ui-list-row-meta', 'Capstone ' + (app.capstoneVersion || '5')), version.lastChild);
    // Not inside the button: the build is there to be selected and compared.
    const build = h('div', 'ui-row');
    build.append(h('span', 'ui-about-build', appVersionText(pick)));
    s.body.append(rowGroup(pick('このアプリについて', 'About'), [
      version,
      build,
      actionRow(pick('ヘルプ', 'Help'), () => router.navigate('/help'), { opens: true }),
      actionRow(pick('初回ガイドをもう一度表示', 'Show onboarding again'), async () => {
        // REG-ORDINARY-GUIDE-REPEAT (ordinary-quality-regressions.browser.mjs):
        // several clicks during the same lazy import must open just one guide.
        if (onboardingPending) return;
        onboardingPending = true;
        try {
          const { showWelcome } = await import('../panels.js');
          if (s.root.isConnected) showWelcome(app, true);
        } catch {
          if (s.root.isConnected) toast(pick('ガイドを開けませんでした。', 'Could not open the guide.'));
        } finally {
          onboardingPending = false;
        }
      }, { cls: 'is-link' }),
    ], { note: pick('解析は端末内で行います。AIへの質問だけが外部サービスを使います。', 'Analysis stays on this device. Only AI questions use an external service.') }));

    restoreLayoutDraft(s.body, layoutDraft);
    if (selectedLayout) s.body.querySelector('.ui-layout-row.is-chosen button')?.focus({ preventScroll: true });
    else if (focusedGroup) s.body.querySelector(`[data-setting-group="${focusedGroup}"] [aria-checked="true"]`)?.focus({ preventScroll: true });
    else if (focusedToggle) s.body.querySelector('.ui-choice-row.toggle')?.focus({ preventScroll: true });
  };

  render();
  return { root: s.root };
}

const FAQ = [
  [
    ['最初に何をすればいいですか？', 'Where should I start?'],
    ['「調べる」タブに、探したい機能やキーワードを入力してください。',
      'Open Investigate and type what you want to know.'],
  ],
  [
    ['命令欄が「…」のまま表示されません', 'Rows show “…”'],
    ['該当範囲を読み込み中です。少し待つか、スクロールし直してください。', 'Still loading. Wait a moment or scroll again.'],
  ],
  [
    ['「.byte」のみ並んでいます', 'Everything shows “.byte”'],
    ['命令ではなくデータ領域です。ファイル全体が「.byte」の場合は、暗号化されているか未対応の CPU の可能性があります。',
      'That part is data, not code. If the whole file looks like this, it may be encrypted or for an unsupported CPU.'],
  ],
  [
    ['関数名が出てきません', 'No function names'],
    ['リリースビルドでは関数名が削除（ストリップ）されています。Hex は外部呼び出しや参照関係から役割を推定します。',
      'Released apps usually have names removed. Hex infers the role from how a function is used.'],
  ],
  [
    ['ファイルはどこかに送信されますか？', 'Is my file uploaded?'],
    ['解析はブラウザ内（ローカル）で行い、開いたバイナリ本体は外部へ送信しません。AI に質問したときだけ、その回答に必要な解析情報をプロバイダへ送信します。',
      'No. Analysis runs on this device. Only when you ask the AI is the analysis it needs sent.'],
  ],
  [
    ['大きいファイルでも開けますか？', 'Can it handle large files?'],
    ['はい。表示に必要な範囲のみを順次読み込むため、大きなファイルでも閲覧できます。',
      'Yes. Only the parts you need are loaded.'],
  ],
];

function renderHelp(app, router) {
  const s = screen(pick('ヘルプ', 'Help'), {
    id: 'help',
  });

  const start = rowGroup(pick('すぐ始める', 'Quick start'), [
    actionRow(pick('調べる', 'Investigate'), () => router.navigate('/investigate'), { glyph: 'investigate', opens: true }),
    actionRow(pick('ARM64 入門', 'ARM64 basics'), () => router.navigate('/learn'), { glyph: 'learn', opens: true }),
    actionRow(pick('用語集', 'Glossary'), () => router.navigate('/learn?mode=glossary'), { glyph: 'type', opens: true }),
    actionRow(pick('サンプルを開く', 'Open sample'), () => app.openSample(), { glyph: 'sample' }),
  ]);

  const shortcutRows = h('dl', 'ui-rows-list ui-shortcuts');
  const refreshShortcutRows = () => {
    const savedKeys = readNavBindings(app.prefs?.navigationKeys);
    const navigationRows = NAV_ACTIONS.map(a => {
      const keys = navActionKeys(savedKeys, a).map(k => k.toUpperCase());
      if (a.id === 'search') keys.unshift('Ctrl/Cmd+K', 'Ctrl/Cmd+G');
      return [keys.join(' · '), a.ja, a.en];
    }).filter(([keys]) => keys);
    const shortcutItems = [
      ...navigationRows,
    ['Alt+←/→ · ⌘[/]', '戻る / 進む', 'Back / Forward'],
    ['N', 'リネーム', 'Rename function or symbol'],
    [';', 'メモを追加・編集', 'Add or edit comment'],
    ['X', '参照元（関数内は「呼び出し」）', 'References (Calls in a function)'],
    ['Space', 'アセンブリ / 疑似C 切替', 'Toggle assembly / Pseudo-C'],
    ['Y', '型を編集（変数・関数）', 'Edit type (variable or function)'],
    ['Shift+S', '値の流れ（スライス）', 'Trace a value (slice)'],
    ['Shift+E', 'ほかの解析ツールと交換', 'Exchange with other tools'],
    ['⌃⌘S · Ctrl+Alt+S', 'サイドバーを表示 / 隠す', 'Show or hide the sidebar'],
    ['B', 'ブックマークを切り替え', 'Toggle bookmark'],
    ['A', '命令の書き換え（パッチ）', 'Patch instruction'],
    ['Shift+I', '条件分岐を反転', 'Invert conditional branch'],
    ['Shift+N', '命令を NOP に置換', 'Replace with NOP'],
    ['Ctrl/Cmd+Z', '元に戻す（名前・メモ・パッチ）', 'Undo rename, comment or patch'],
    ['Ctrl/Cmd+F', '現在の画面内を検索', 'Find in current view'],
  ];
    shortcutRows.replaceChildren(...shortcutItems.map(([keys, ja, en]) => {
      const row = h('div', 'ui-row ui-shortcut');
      const combo = h('dd', 'ui-key-caps');
      // "A · / · B" are alternatives; "Alt+←/→" stays one key cap.
      for (const key of keys.split(' · ')) combo.append(h('kbd', null, key));
      row.append(h('dt', 'ui-row-words', pick(ja, en)), combo);
      return row;
    }));
  };
  refreshShortcutRows();
  const shortcuts = rowGroup(pick('キーボードショートカット', 'Keyboard shortcuts'), [], { cls: 'ui-shortcuts-card' });
  shortcuts.querySelector('.ui-rows-list').replaceWith(shortcutRows);
  shortcuts.addEventListener('hex:nav-key-save', ({ detail }) => {
    if (detail.app === app) refreshShortcutRows();
  });

  const faq = rowGroup(pick('よくある質問', 'Frequently asked questions'), FAQ.map(([q, a]) => {
    const item = h('details', 'ui-faq-item');
    const question = h('summary', 'ui-row');
    question.append(rowWords(pick(q[0], q[1])));
    item.append(question, h('p', 'ui-help-answer', pick(a[0], a[1])));
    return item;
  }), { cls: 'ui-faq' });
  s.body.append(start, faq, shortcuts);
  return { root: s.root };
}

function runTryAction(app, router, action) {
  switch (action) {
    case 'sample': app.openSample(); break;
    case 'strings': router.navigate('/explorer/strings'); break;
    case 'functions': router.navigate('/explorer/functions'); break;
    case 'sections': router.navigate('/explorer/sections'); break;
    case 'struct': router.navigate('/explorer/data'); break;
    case 'explain':
      if (app.setExplain(true) === false) reportAppearanceSave(false);
      else toast(pick('命令の解説をオンにしました。', 'Instruction explanations are now on.'));
      router.navigate('/code');
      break;
    default: break;
  }
}

function chapterBlock(app, router, block) {
  switch (block.t) {
    case 'p': return h('p', 'ui-learn-paragraph', block.text);
    case 'h': return h('h3', 'ui-learn-heading', block.text);
    case 'code': {
      const pre = h('pre', 'ui-learn-code');
      pre.append(codeLines(h('code'), block.lines));
      return pre;
    }
    case 'note': return h('aside', 'ui-learn-note', block.text);
    case 'list': {
      const ul = h('ul', 'ui-learn-list');
      for (const item of block.items || []) ul.append(h('li', null, item));
      return ul;
    }
    case 'term': {
      const wrap = h('div', 'ui-setting-chips');
      for (const id of block.ids || []) {
        const entry = GLOSSARY[id];
        if (!entry) continue;
        wrap.append(uiButton(entry.term, { cls: 'ui-secondary-action', onClick: () => router.navigate('/learn?term=' + encodeURIComponent(id)) }));
      }
      return wrap;
    }
    case 'try': return uiButton(block.text, { cls: 'ui-primary-action', onClick: () => runTryAction(app, router, block.action) });
    default: return null;
  }
}

/*
 * The chapters, and beside them in a wide window the one being read. On a
 * phone the list and a chapter are two screens (css/native.css shows one).
 */
function chapterList(router, progress, { next = -1, open = null } = {}) {
  const rows = list();
  CHAPTERS.forEach((chapter, index) => {
    const row = listRow({
      title: chapter.title,
      subtitle: chapter.subtitle,
      onClick: () => router.navigate('/learn?chapter=' + encodeURIComponent(chapter.id)),
    });
    const number = h('span', 'ui-lesson-number', progress[chapter.id] ? '✓' : String(index + 1));
    if (progress[chapter.id]) number.setAttribute('aria-label', pick('読了', 'Complete'));
    if (chapter === open) row.setAttribute('aria-current', 'page');
    else if (index === next) row.setAttribute('aria-current', 'step');
    row.prepend(number);
    rows.append(row);
  });
  return rows;
}

/** One part of a list-and-content screen. `side` hides it on a phone. */
function pane(cls, side = false) { return h('div', cls + (side ? ' nt-wide-only' : '')); }

function chapterText(app, router, chapter) {
  const doc = h('article', 'ui-learning-doc');
  for (const block of chapter.blocks || []) {
    const node = chapterBlock(app, router, block);
    if (node) doc.append(node);
  }
  return doc;
}

function renderChapter(app, router, chapter) {
  const index = CHAPTERS.indexOf(chapter);
  const s = screen(chapter.title, {
    id: 'learn', subtitle: chapter.subtitle,
  });
  const progress = loadProgress();
  s.heading.prepend(h('span', 'ui-chapter-number', pick(`第${index + 1}章`, `Chapter ${index + 1}`)));
  const navTop = h('div', 'ui-learning-nav');
  navTop.append(uiButton(pick('← 一覧', '← Chapters'), { cls: 'ui-secondary-action', onClick: () => router.navigate('/learn') }));
  navTop.append(uiButton(progress[chapter.id] ? pick('未読に戻す', 'Mark unread') : pick('読了にする', 'Mark complete'), {
    cls: 'ui-secondary-action',
    pressed: !!progress[chapter.id],
    onClick: () => {
      const next = loadProgress();
      if (next[chapter.id]) delete next[chapter.id]; else next[chapter.id] = true;
      if (!persistLessonProgress(next)) return;
      router.navigate('/learn?chapter=' + encodeURIComponent(chapter.id) + '&v=' + Date.now(), { replace: true });
    },
  }));
  navTop.firstElementChild.classList.add('nt-phone-only');
  const side = pane('nt-list-pane', true);
  const toGlossary = h('div', 'ui-learning-nav');
  toGlossary.append(uiButton(pick('用語集を開く', 'Open glossary'), { cls: 'ui-secondary-action', onClick: () => router.navigate('/learn?mode=glossary') }));
  side.append(toGlossary, chapterList(router, progress, { open: chapter }));
  const text = pane('nt-text-pane');
  const heading = pane('nt-text-title');
  heading.setAttribute('aria-hidden', 'true'); // the screen's own heading says it
  heading.append(h('span', null, pick(`第${index + 1}章`, `Chapter ${index + 1}`)), h('strong', null, chapter.title));
  s.body.classList.add('nt-reader');
  s.body.append(side, text);
  text.append(navTop, heading, chapterText(app, router, chapter));

  const nav = h('div', 'ui-learning-nav');
  if (index > 0) nav.append(uiButton(pick('← 前の章', '← Previous'), {
    cls: 'ui-secondary-action', onClick: () => router.navigate('/learn?chapter=' + encodeURIComponent(CHAPTERS[index - 1].id)),
  }));
  if (index < CHAPTERS.length - 1) nav.append(uiButton(pick('次の章 →', 'Next →'), {
    cls: 'ui-primary-action',
    onClick: () => {
      const next = loadProgress(); next[chapter.id] = true;
      persistLessonProgress(next, () => router.navigate('/learn?chapter=' + encodeURIComponent(CHAPTERS[index + 1].id)));
    },
  }));
  text.append(nav);
  return { root: s.root };
}

/**
 * The text of a term. REG-GLOSSARY-LINES (tests/ui/guide-screens.browser.mjs):
 * twenty terms explain registers, flags or instructions line by line. The lines
 * ran together in one paragraph; each stands alone now, its name before what it
 * means.
 */
function termBody(body) {
  const parts = [];
  for (const block of String(body || '').split('\n\n')) {
    let lines = null;
    for (const line of block.split('\n')) {
      if (!line.startsWith('\u3000')) { lines = null; parts.push(h('p', 'ui-learn-paragraph', line)); continue; }
      if (!lines) parts.push(lines = h('dl', 'ui-term-lines'));
      const text = line.trim();
      const [, name, meaning] = /^([^\s→][^→]*?)(?:[\u3000 ]*…\s*|[ \u3000]*\u3000\s*)(\S.*)$/.exec(text) ?? [];
      const row = h('div');
      row.append(...(name ? [h('dt', null, name), h('dd', null, meaning)] : [h('dd', 'is-whole', text)]));
      lines.append(row);
    }
  }
  return parts;
}

function renderGlossary(router, selectedTerm, query = '') {
  const entry = selectedTerm && Object.hasOwn(GLOSSARY, selectedTerm) ? GLOSSARY[selectedTerm] : null;
  const s = screen(pick('用語集', 'Glossary'), {
    id: 'learn',
  });
  const top = h('div', 'ui-learning-nav');
  top.append(uiButton(pick('← 学習コース', '← Learning'), { cls: 'ui-secondary-action', onClick: () => router.navigate('/learn') }));
  s.body.classList.add('nt-reader');
  const side = pane('nt-list-pane', !!entry);
  const text = pane('nt-text-pane', !entry);

  if (entry) {
    const term = card(entry.term, { subtitle: entry.read && entry.read !== entry.term ? entry.read : '' });
    if (entry.short) term.body.append(h('strong', 'ui-glossary-short', entry.short));
    term.body.append(...termBody(entry.body));
    if (entry.related?.length) {
      term.body.append(sectionTitle(pick('関連する用語', 'Related terms')));
      const related = h('div', 'ui-setting-chips');
      for (const id of entry.related) {
        if (!Object.hasOwn(GLOSSARY, id)) continue;
        related.append(uiButton(GLOSSARY[id].term, { cls: 'ui-secondary-action', onClick: () => router.navigate('/learn?term=' + encodeURIComponent(id)) }));
      }
      term.body.append(related);
    }
    text.append(term.root);
  } else text.append(emptyState(pick('用語を選んでください', 'Choose a term')));

  const field = h('input', 'ui-search-field');
  field.type = 'search';
  field.placeholder = pick('用語を検索', 'Search terms');
  field.autocomplete = 'off'; field.autocapitalize = 'off'; field.spellcheck = false;
  field.value = query;
  const results = list();
  const render = () => {
    results.replaceChildren();
    const ids = searchGlossary(field.value);
    if (!ids.length) {
      results.append(emptyState(pick('見つかりません', 'Nothing found'), pick('別のキーワードで検索してください。', 'Try another term.')));
      return;
    }
    for (const id of ids) {
      const item = Object.hasOwn(GLOSSARY, id) ? GLOSSARY[id] : null;
      if (!item) continue;
      const row = listRow({ title: item.term, subtitle: item.short, onClick: () => {
        const words = field.value.trim();
        router.navigate('/learn?term=' + encodeURIComponent(id) + (words ? '&q=' + encodeURIComponent(words) : ''));
      } });
      if (item === entry) row.setAttribute('aria-current', 'page');
      results.append(row);
    }
  };
  const { cancel: cancelSearch } = bindIndexSearch(field, render, 80);
  field.setAttribute('aria-label', field.placeholder);
  const head = h('div', 'nt-list-head');
  head.append(top, field);
  side.append(head, results);
  if (entry) {
    // On a phone the way back stands above the term, as before.
    const back = h('div', 'ui-learning-nav nt-phone-only');
    back.append(uiButton(pick('← 学習コース', '← Learning'), { cls: 'ui-secondary-action', onClick: () => router.navigate('/learn') }));
    text.prepend(back);
  }
  s.body.append(side, text);
  render();
  if (entry) {
    requestAnimationFrame?.(() => {
      const current = results.querySelector?.('[aria-current="page"]');
      if (current?.isConnected) side.scrollTop = Math.max(0, current.offsetTop - side.clientHeight / 2);
    });
    return { root: s.root, dispose: cancelSearch };
  }
  return { root: s.root, focus: () => field.focus(), dispose: cancelSearch };
}

function renderLearn(app, router, route) {
  const term = route?.query?.get('term');
  if (term) return renderGlossary(router, term, route.query.get('q') || '');
  if (route?.query?.get('mode') === 'glossary') return renderGlossary(router, null);
  const chapterId = route?.query?.get('chapter');
  const chapter = chapterId ? chapterById(chapterId) : null;
  if (chapter) return renderChapter(app, router, chapter);

  const s = screen(pick('学ぶ', 'Learn'), {
    id: 'learn',
    subtitle: lang() === 'ja' ? undefined : 'Lessons in Japanese',
  });
  const progress = loadProgress();
  const done = CHAPTERS.filter((c) => progress[c.id]).length;
  const next = CHAPTERS.findIndex(c => !progress[c.id]);
  const progressCard = card(done ? pick(`${done} / ${CHAPTERS.length} 章を読了`, `${done} of ${CHAPTERS.length} chapters complete`) : null, { className: 'ui-learn-progress' });
  const meter = h('progress', 'ui-progress');
  meter.max = CHAPTERS.length;
  meter.value = done;
  meter.setAttribute('aria-label', pick('進み具合', 'Progress'));
  if (done) progressCard.body.append(meter);
  const progressActions = h('div', 'ui-actions');
  if (next >= 0) {
    const label = done ? pick(`第${next + 1}章から続ける`, `Continue at chapter ${next + 1}`) : pick('第1章を読む', 'Read chapter 1');
    progressActions.append(uiButton(label, { cls: 'ui-primary-action', onClick: () => router.navigate('/learn?chapter=' + encodeURIComponent(CHAPTERS[next].id)) }));
  }
  progressActions.append(uiButton(pick('用語集を開く', 'Open glossary'), { cls: 'ui-secondary-action', onClick: () => router.navigate('/learn?mode=glossary') }));
  if (done) progressActions.append(uiButton(pick('進捗をリセット', 'Reset progress'), {
    cls: 'ui-secondary-action ui-reset-progress', onClick: () => {
      if (persistLessonProgress({})) router.navigate('/learn?reset=' + Date.now(), { replace: true });
    },
  }));
  progressCard.body.append(progressActions);
  const side = pane('nt-list-pane');
  side.append(progressCard.root, chapterList(router, progress, { next, open: null }));
  const text = pane('nt-text-pane', true);
  const shown = CHAPTERS[next >= 0 ? next : 0];
  const heading = pane('nt-text-title');
  heading.append(h('span', null, pick(`第${CHAPTERS.indexOf(shown) + 1}章`, `Chapter ${CHAPTERS.indexOf(shown) + 1}`)), h('strong', null, shown.title));
  text.append(heading, chapterText(app, router, shown));
  s.body.classList.add('nt-reader');
  s.body.append(side, text);
  return { root: s.root };
}

export function renderSecondaryRoute(app, router, route) {
  switch (route?.route?.id) {
    case 'settings': return renderSettings(app, router);
    case 'help': return renderHelp(app, router);
    case 'learn': return renderLearn(app, router, route);
    default: throw new Error('Unsupported secondary route: ' + String(route?.route?.id));
  }
}
