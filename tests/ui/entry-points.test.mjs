/* REG-ENTRY-POINTS: every action has one home in the window and is found by
   name in the command search (docs/ui-information-architecture.md). Before,
   undo, reports, snapshots, the error list, sections and the changes file were
   in a menu only, and the same action had up to three names. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { COMMANDS, classifyOmnibox } from '../../js/ai/interaction/omnibox.js';
import { buildOmniboxCandidatesSync } from '../../js/ui/omnibox-dispatch.js';
import { hasIcon } from '../../js/ui/icons.js';
import { PLACES } from '../../js/ui/source-list-layout.js';

const read = (path) => readFileSync(new URL('../../' + path, import.meta.url), 'utf8');
const base = read('js/ui/product-base.js');
const run = base.slice(base.indexOf('const runCommand = (intent) => {'), base.indexOf('const showNoResultsNextActions'));
const window = base.slice(base.indexOf("cls: 'ui-more-button'"), base.indexOf('chrome.append(saveErrorBadge, more);'));

/* Everything that could be started from the toolbar, the ⋯ menus, the title
   menu, 高度な機能 and the menu of a line before they were sorted. Removing a
   name here means the reader lost something. */
const ACTIONS = {
  places: ['code', 'explorer', 'results', 'investigate', 'bookmarks', 'strings', 'functions'],
  toolbar: ['ai', 'agent', 'undo', 'redo'],
  file: ['open', 'import', 'export', 'report-html', 'report-md', 'interop', 'history', 'diff'],
  app: ['settings', 'advanced', 'diagnostics', 'learn', 'help', 'sample', 'sidebar', 'sidebar-edit'],
  code: ['search', 'jump', 'bytes', 'section'],
  function: ['rename', 'comment', 'bookmark', 'bookmark-note', 'type', 'patch', 'recover', 'pseudocode', 'overview', 'flow', 'calls', 'evidence', 'run'],
  line: ['xrefs', 'slice'],
  advanced: ['file-info', 'sections', 'structure', 'graphics', 'tools', 'changes-export', 'changes-import', 'changes-reset'],
};

test('every action is a command with one home, and the command does something', () => {
  assert.deepEqual(COMMANDS.map(({ id }) => id).sort(), Object.values(ACTIONS).flat().sort());
  for (const [home, ids] of Object.entries(ACTIONS)) for (const id of ids) {
    const command = COMMANDS.find((item) => item.id === id);
    assert.equal(command.home, home, id);
    assert.ok(hasIcon(command.icon), `${id}: icon ${command.icon}`);
    assert.match(run, new RegExp(`case '${id}':`), id);
  }
});

test('every action is found by its own words, in both languages', () => {
  for (const { id, ja, en } of COMMANDS) {
    for (const [words, isJa] of [[ja, true], [en, false]]) {
      const { items } = buildOmniboxCandidatesSync({ store: { get: () => null } }, '>' + words, { ja: () => isJa });
      assert.ok(items.some((item) => item.command === id && item.title === words), `>${words}`);
    }
  }
  // `>` alone lists all of them, not the first ten.
  assert.equal(buildOmniboxCandidatesSync({ store: { get: () => null } }, '>', { ja: () => true }).items.length, COMMANDS.length);
});

test('the class tree is offered once the file has one; its home is the index', () => {
  const find = (has) => buildOmniboxCandidatesSync({ store: { get: () => null } }, '>クラスツリー', { ja: () => true, hasVirtualTree: () => has }).items.some((item) => item.command === 'classtree');
  assert.deepEqual([find(true), find(false)], [true, false]);
  assert.match(run, /case 'classtree':/);
  assert.match(base, /classTreeBtn = uiButton/);
});

test('no two actions answer to the same word', () => {
  const words = ['undo', '元に戻す', 'bytes', 'バイト検索', '履歴', 'レポート', 'エラー', 'サイドバー', 'サイドバーを編集', '変更点を書き出す', 'フロー', '呼び出し', '概要', '根拠', '実行', 'メモ', 'セクション', '構造', '解析ツール', '区画', 'リセット'];
  for (const word of words) {
    assert.equal(COMMANDS.filter((command) => command.match.test(word)).length, 1, word);
    assert.ok(classifyOmnibox('>' + word).command, word);
  }
});

test('the menu of the window holds the file and the app, and takes its words from the commands', () => {
  const inMenu = [...window.matchAll(/commandItem\('([\w-]+)'\)/g)].map((match) => match[1]);
  assert.equal(new Set(inMenu).size, inMenu.length, 'nothing twice');
  assert.deepEqual(inMenu.toSorted(), [...ACTIONS.file, ...ACTIONS.app.filter((id) => id !== 'sidebar'), 'undo', 'redo'].sort());
  assert.doesNotMatch(window, /label:/, 'no second name for an action');
});

test('settings stay reachable whatever the sidebar shows', () => {
  assert.match(window, /commandItem\('sidebar-edit'\), commandItem\('settings'\)/);
  for (const place of PLACES.filter((item) => item.command)) assert.ok(COMMANDS.some(({ id }) => id === place.command), place.id);
});

test('REG-COMMAND-WORDS: the name of an action works without the >', async () => {
  const { buildOmniboxCandidates } = await import('../../js/ui/omnibox-dispatch.js');
  const app = { store: { get: () => null }, symbols: null };
  const { items } = await buildOmniboxCandidates(app, '設定', { ja: () => true });
  assert.equal(items[0]?.command, 'settings');
});
