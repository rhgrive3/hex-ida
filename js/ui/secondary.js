import { NAV_ACTIONS, NAV_KEYS, navActionKeys, readNavBindings, changeNavBinding, saveNavigationBinding } from './navigation-keys.js';
import { alertDialog, reportAppearanceSave } from '../ui.js';
import {
  h, uiButton, screen, card, listRow, sectionTitle, emptyState, bindIndexSearch,
} from './primitives.js';
import { pick, lang } from '../i18n.js';
import { plainInstructionStyleHint } from '../viewer/architecture-presentation.js';
import { CHAPTERS, codeLines, loadProgress, chapterById } from '../learn.js';
import { persistLessonProgress } from './lesson-progress.js';
import { GLOSSARY, searchGlossary } from '../glossary.js';
import { toast } from '../ui.js';
import { appVersionText } from './app-version.js';
import { layoutProfileCard } from './layout-profile-card.js';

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
    // Language changes replace the whole route; other choices rebuild the body.
    // A later frame must not steal focus back from the next control.
    const afterClick = document.activeElement;
    requestAnimationFrame(() => {
      if (document.activeElement !== afterClick) return;
      document.querySelector(`[data-setting-group="${id}"] [aria-checked="true"]`)?.focus({ preventScroll: true });
    });
  });
  return root;
}

/*
 * An option, not a link: a radio (or checkbox for `toggle`) mark and no
 * chevron. The old rows used a ✓ plus "›", which read as "opens a screen".
 */
function choiceRow({ title, subtitle, selected, onClick, toggle = false, nested = false }) {
  const row = h('button', 'ui-list-row ui-choice-row' + (toggle ? ' toggle' : '') + (nested ? ' sub' : ''));
  row.type = 'button';
  if (toggle) row.setAttribute('aria-pressed', String(!!selected));
  else {
    row.setAttribute('role', 'radio');
    row.setAttribute('aria-checked', String(!!selected));
    row.tabIndex = selected ? 0 : -1;
  }
  if (onClick) row.addEventListener('click', onClick);
  const mark = h('span', 'ui-choice-mark');
  mark.setAttribute('aria-hidden', 'true');
  const main = h('span', 'ui-list-row-main');
  main.append(h('strong', 'ui-list-row-title', title));
  if (subtitle) main.append(h('span', 'ui-list-row-subtitle', subtitle));
  row.append(mark, main);
  return row;
}

/* One setting on one line: its name, and its choices as a segmented radio group. */
function settingRow(label, id, options, selected, onSelect) {
  const row = h('div', 'ui-setting-row');
  const group = radioGroup(label, id, 'ui-segment');
  for (const [key, title, ariaLabel] of options) {
    const option = uiButton(title, { cls: 'ui-segment-option', ariaLabel, onClick: () => onSelect(key) });
    option.setAttribute('role', 'radio');
    option.setAttribute('aria-checked', String(key === selected));
    option.tabIndex = key === selected ? 0 : -1;
    group.append(option);
  }
  row.append(h('span', 'ui-setting-label', label), group);
  return row;
}

// A queued storage write can finish after Settings has rebuilt its controls.
// Notify only the mounted shortcut cards; no global listener or full rerender.
function notifyNavigationKeySettings(app, actionId, outcome) {
  for (const root of document.querySelectorAll('.ui-navigation-key-settings')) {
    root.dispatchEvent(new CustomEvent('hex:nav-key-save', {
      detail: { app, actionId, outcome },
    }));
  }
}

function navigationKeySettings(app) {
  const section = card(pick('画面移動のショートカット', 'Navigation shortcuts'),
    { className: 'ui-navigation-key-settings' });
  const status = h('p', 'ui-help-answer');
  status.setAttribute('role', 'status');
  section.body.append(h('p', 'ui-help-answer', pick(
    '単独キーは入力中や、ボタン・リンクなどの操作項目にフォーカスしている間は作動しません。Ctrl/Cmd+K の検索はそのまま使えます。',
    'Single-key shortcuts do not run while typing or when a control such as a button or link has focus. Ctrl/Cmd+K still opens search.',
  )));
  const saveFailed = () => pick('キー設定を保存できませんでした。変更前の割り当てを使用します。',
    'Could not save shortcuts. Your previous bindings are still in use.');
  const fields = new Map();
  const refresh = () => {
    const bindings = readNavBindings(app.prefs?.navigationKeys);
    for (const [id, field] of fields) {
      field.value = bindings[id] || 'default';
      for (const option of field.children) {
        option.disabled = NAV_KEYS.includes(option.value)
          && !changeNavBinding(bindings, id, option.value);
      }
    }
  };
  for (const action of NAV_ACTIONS) {
    const label = h('label', 'ui-setting-row');
    const title = pick(action.ja, action.en);
    const field = document.createElement('select');
    field.dataset.navKey = action.id;
    const defaults = action.keys.map(k => k.toUpperCase()).join(' / ') || pick('なし', 'None');
    for (const [value, text] of [['default', pick('既定', 'Default') + ': ' + defaults],
      ['off', pick('無効', 'Off')], ...NAV_KEYS.map(k => [k, k.toUpperCase()])]) {
      const option = h('option', null, text);
      option.value = value;
      field.append(option);
    }
    fields.set(action.id, field);
    field.addEventListener('change', async () => {
      const outcome = await saveNavigationBinding(app.prefs, action.id, field.value);
      notifyNavigationKeySettings(app, action.id, outcome);
    });
    label.append(h('span', 'ui-setting-label', title), field);
    section.body.append(label);
  }
  section.body.append(uiButton(pick('キーを既定に戻す', 'Restore default keys'), {
    cls: 'ui-secondary-action',
    onClick: async () => {
      const outcome = await saveNavigationBinding(app.prefs, null);
      notifyNavigationKeySettings(app, null, outcome);
    },
  }), status);
  section.root.addEventListener('hex:nav-key-save', ({ detail }) => {
    if (detail.app !== app) return;
    refresh();
    if (detail.outcome === 'failed') status.textContent = saveFailed();
    else if (detail.outcome === 'unavailable') {
      status.textContent = pick('このキーは使用できません。', 'That key is unavailable.');
    } else if (detail.actionId === null) {
      status.textContent = pick('キーを既定に戻しました。', 'Default keys restored.');
    } else {
      const action = NAV_ACTIONS.find(a => a.id === detail.actionId);
      const field = fields.get(detail.actionId);
      if (action && field) status.textContent = pick(action.ja, action.en) + ': ' + field.selectedOptions[0].textContent;
    }
  });
  refresh();
  return section.root;
}

function renderSettings(app, router) {
  const s = screen(pick('設定', 'Settings'), { id: 'settings' });

  const render = (selectedLayout = '') => {
    const focusedGroup = document.activeElement?.closest('[data-setting-group]')?.dataset.settingGroup;
    const focusedToggle = document.activeElement?.matches('.ui-choice-row.toggle');
    s.body.replaceChildren();

    const appearance = card(pick('表示', 'Appearance'));
    appearance.body.append(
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
        reportAppearanceSave(app.setLanguage(key));
        router.navigate('/settings?lang=' + key, { replace: true });
      }),
    );
    s.body.append(appearance.root, layoutProfileCard(app, render, selectedLayout));

    const code = card(pick('コード', 'Code'));
    const styleHint = plainInstructionStyleHint(app.store.get('architecture') || app.store.get('capability')?.architecture);
    code.body.append(choiceRow({
      title: pick('命令の解説を表示', 'Explain each instruction'),
      subtitle: app.prefs.explain ? styleHint : null,
      selected: !!app.prefs.explain,
      toggle: true,
      onClick: () => { app.setExplain(!app.prefs.explain); render(); },
    }));
    if (app.prefs.explain && !styleHint) {
      code.body.append(settingRow(pick('解説の形式', 'Explanation style'), 'note-style', [
        ['ja', pick('文章', 'Plain')],
        ['pseudo', pick('疑似C', 'Pseudocode')],
        ['both', pick('両方', 'Both')],
      ], app.prefs.noteStyle || 'ja', (key) => { app.setNoteStyle(key); render(); }));
    }
    code.body.append(settingRow(pick('16進の区切り', 'Hex spacing'), 'hex-spacing', [
      ['spaced', 'F6 57 BD', pick('1バイトずつ空ける', 'Space-separated bytes')],
      ['joined', 'F657BD', pick('続けて表示', 'Joined bytes')],
    ], app.store.get('hexJoined') ? 'joined' : 'spaced', (key) => { app.setHexJoined(key === 'joined'); render(); }));
    s.body.append(code.root, navigationKeySettings(app));

    const about = card(pick('このアプリについて', 'About'));
    const version = listRow({
      title: 'Hex',
      subtitle: pick('端末内で解析します（AIへの質問を除く）', 'Analysis stays on this device except for AI questions'),
      meta: 'Capstone ' + (app.capstoneVersion || '5'),
      onClick: () => alertDialog(pick('アプリ情報', 'App information'), [
        'Hex',
        'Capstone ' + (app.capstoneVersion || '5'),
        pick('バイナリの解析はこの端末内で行います。AIへの質問は外部サービスを使用します。',
          'Binary analysis runs on this device. AI questions use an external service.'),
      ].join('\n')),
    });
    version.classList.add('ui-about-version');
    about.body.append(version, h('p', 'ui-about-build', appVersionText(pick)));
    const aboutActions = h('div', 'ui-actions');
    aboutActions.append(uiButton(pick('初回ガイドをもう一度表示', 'Show onboarding again'), {
      cls: 'ui-secondary-action',
      onClick: async () => {
        try {
          const { showWelcome } = await import('../panels.js');
          if (s.root.isConnected) showWelcome(app, true);
        } catch {
          toast(pick('ガイドを開けませんでした。', 'Could not open the guide.'));
        }
      },
    }));
    about.body.append(aboutActions);
    s.body.append(about.root);
    if (selectedLayout) s.body.querySelector('.ui-layout-profiles select')?.focus({ preventScroll: true });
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

  const start = sectionTitle(pick('すぐ始める', 'Quick start'));
  const actions = list();
  actions.append(listRow({
    icon: 'investigate',
    title: pick('調べる', 'Investigate'),
    onClick: () => router.navigate('/investigate'),
  }));
  actions.append(listRow({
    icon: 'learn',
    title: pick('ARM64 入門', 'ARM64 basics'),
    onClick: () => router.navigate('/learn'),
  }));
  actions.append(listRow({
    icon: 'type',
    title: pick('用語集', 'Glossary'),
    onClick: () => router.navigate('/learn?mode=glossary'),
  }));
  actions.append(listRow({
    icon: 'sample',
    title: pick('サンプルを開く', 'Open sample'),
    onClick: () => app.openSample(),
  }));


  const shortcuts = card(pick('キーボードショートカット', 'Keyboard Shortcuts'), { className: 'ui-shortcuts-card' });
  const shortcutRows = h('dl', 'ui-shortcuts');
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
    ['Shift+E', '相互運用データを書き出す', 'Export interop data'],
    ['B', 'ブックマークを切り替え', 'Toggle bookmark'],
    ['A', '命令の書き換え（パッチ）', 'Patch instruction'],
    ['Shift+I', '条件分岐を反転', 'Invert conditional branch'],
    ['Shift+N', '命令を NOP に置換', 'Replace with NOP'],
    ['Ctrl/Cmd+Z', '元に戻す（名前・メモ・パッチ）', 'Undo rename, comment or patch'],
    ['Ctrl/Cmd+F', '現在の画面内を検索', 'Find in current view'],
  ];
  for (const [keys, ja, en] of shortcutItems) {
    const row = h('div', 'ui-shortcut');
    const combo = h('dd');
    // "A · / · B" are alternatives; "Alt+←/→" stays one key cap.
    for (const key of keys.split(' · ')) combo.append(h('kbd', null, key));
    row.append(h('dt', null, pick(ja, en)), combo);
    shortcutRows.append(row);
  }
  shortcuts.body.append(shortcutRows);

  const faq = h('div', 'ui-list ui-faq');
  for (const [q, a] of FAQ) {
    const item = h('details', 'ui-faq-item');
    item.append(h('summary', null, pick(q[0], q[1])), h('p', 'ui-help-answer', pick(a[0], a[1])));
    faq.append(item);
  }
  s.body.append(start, actions, sectionTitle(pick('よくある質問', 'Frequently asked questions')), faq, shortcuts.root);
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
      app.setExplain(true);
      toast(pick('命令の解説をオンにしました。', 'Instruction explanations are now on.'));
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
  const heading = pane('nt-text-title', true);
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
    for (const p of String(entry.body || '').split('\n\n')) term.body.append(h('p', 'ui-learn-paragraph', p));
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
