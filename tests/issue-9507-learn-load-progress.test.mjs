import assert from 'node:assert/strict';
import { loadProgress, saveProgress } from '../js/learn.js';

// Setup mock localStorage in globalThis if needed
const storage = new Map();
const mockLocalStorage = {
  getItem(key) {
    return storage.has(key) ? storage.get(key) : null;
  },
  setItem(key, value) {
    storage.set(key, String(value));
  },
  removeItem(key) {
    storage.delete(key);
  },
  clear() {
    storage.clear();
  },
};

globalThis.localStorage = mockLocalStorage;

const KEY = 'hexviewer.learn.v1';

// Case 1: Array stored in localStorage
mockLocalStorage.setItem(KEY, JSON.stringify(['ch1', 'ch2']));
let progress = loadProgress();
assert.deepEqual(progress, {}, 'loadProgress should reject array data and return empty object');

// Verify mutating progress and saving doesn't corrupt as array
progress['ch1'] = true;
assert.equal(saveProgress(progress), true);
assert.deepEqual(loadProgress(), { ch1: true });

// Case 2: Array-like / other non-plain objects in JSON (e.g. primitives)
mockLocalStorage.setItem(KEY, JSON.stringify('string-value'));
assert.deepEqual(loadProgress(), {});

mockLocalStorage.setItem(KEY, JSON.stringify(12345));
assert.deepEqual(loadProgress(), {});

mockLocalStorage.setItem(KEY, JSON.stringify(true));
assert.deepEqual(loadProgress(), {});

mockLocalStorage.setItem(KEY, JSON.stringify(null));
assert.deepEqual(loadProgress(), {});

// Case 3: Valid plain object
mockLocalStorage.setItem(KEY, JSON.stringify({ ch1: true, ch2: false }));
assert.deepEqual(loadProgress(), { ch1: true, ch2: false });

// Failures must reach the screen rather than losing a mark or reset silently.
const { installSheetDom } = await import('./helpers/sheet-dom.mjs');
const overlays = installSheetDom();
const { setLang } = await import('../js/i18n.js');
const { renderSecondaryRoute } = await import('../js/ui/secondary.js');
const routes = [];
const router = { navigate(path) { routes.push(path); } };
function press(query, label) {
  const view = renderSecondaryRoute({}, router, { route: { id: 'learn' }, query: new URLSearchParams(query) });
  const button = view.root.querySelectorAll('button').find(b => b.textContent === label);
  assert.ok(button, label);
  button.click();
}
for (const [language, error, unread, reset, next, message] of [
  ['ja', 'QuotaExceededError', '未読に戻す', '進捗をリセット', '次の章 →', /進捗を保存できませんでした/],
  ['en', 'SecurityError', 'Mark unread', 'Reset progress', 'Next →', /progress was not saved/i],
]) {
  setLang(language);
  const previous = mockLocalStorage.setItem;
  routes.length = 0;
  try {
    mockLocalStorage.setItem = () => { throw new DOMException('Test storage refusal', error); };
    for (const [query, button] of [['chapter=ch1', unread], ['', reset]]) {
      press(query, button);
      assert.match(overlays.querySelector('.toast').textContent, message);
      assert.equal(routes.length, 0);
      assert.deepEqual(loadProgress(), { ch1: true, ch2: false });
    }
    press('chapter=ch2', next); // Reading can continue even if storage is unavailable.
    assert.match(overlays.querySelector('.toast').textContent, message);
    assert.deepEqual(routes, ['/learn?chapter=ch3']);
    assert.deepEqual(loadProgress(), { ch1: true, ch2: false });
  } finally { mockLocalStorage.setItem = previous; }
}
routes.length = 0;
press('chapter=ch2', 'Mark complete');
assert.equal(routes.length, 1);
assert.equal(loadProgress().ch2, true);
press('', 'Reset progress');
assert.equal(routes.length, 2);
assert.deepEqual(loadProgress(), {});
// REG-LEARN-NEXT-SHEET: opening a new Sheet dismisses an existing plain toast.
const { showChapter } = await import('../js/panels-base.js');
const { closeAllSheets, Sheet } = await import('../js/ui.js');
const { t } = await import('../js/i18n.js');
const activeSheet = () => overlays.querySelectorAll('.sheet').filter(node => !node.classList.contains('parked')).at(-1);
for (const [language, error, message] of [
  ['en', 'QuotaExceededError', /progress was not saved/i],
  ['ja', 'SecurityError', /進捗を保存できませんでした/],
  ['en', null, null],
  ['ja', null, null],
]) {
  closeAllSheets();
  setLang(language);
  mockLocalStorage.setItem(KEY, JSON.stringify({ ch1: true, ch2: false }));
  const previous = mockLocalStorage.setItem;
  try {
    if (error) mockLocalStorage.setItem = () => { throw new DOMException('Test storage refusal', error); };
    showChapter({}, 1);
    const next = activeSheet().querySelectorAll('button').find(b => b.textContent === t('btn.next'));
    assert.ok(next);
    next.click();
    assert.equal(activeSheet().querySelector('.sheet-title').textContent, t('learn.chapter', { n: 3 }));
    assert.equal(loadProgress().ch2, !error);
    if (error) assert.match(overlays.querySelector('.toast')?.textContent ?? '', message);
    else assert.equal(overlays.querySelector('.toast'), null);
  } finally {
    mockLocalStorage.setItem = previous;
    closeAllSheets();
  }
}
// REG-LEARN-NEXT-THROW: the storage warning survives a synchronous navigation
// exception, including a transition that opened a new sheet before throwing.
for (const [language, next, message] of [
  ['en', 'Next →', /progress was not saved/i],
  ['ja', '次の章 →', /進捗を保存できませんでした/],
]) {
  for (const rejectSave of [false, true]) {
    for (const openedDestination of [false, true]) {
      closeAllSheets();
      new Sheet('Clear previous toast');
      closeAllSheets();
      setLang(language);
      mockLocalStorage.setItem(KEY, JSON.stringify({ ch1: true, ch2: false }));
      const previousSave = mockLocalStorage.setItem, previousNavigate = router.navigate;
      const navigationError = new Error('Test navigation failure');
      let attempted = 0;
      try {
        if (rejectSave) mockLocalStorage.setItem = () => { throw new DOMException('Test storage refusal', 'QuotaExceededError'); };
        router.navigate = path => {
          assert.equal(path, '/learn?chapter=ch3');
          attempted++;
          assert.equal(loadProgress().ch2, !rejectSave);
          if (openedDestination) new Sheet('Partly opened destination');
          throw navigationError;
        };
        assert.throws(() => press('chapter=ch2', next), error => error === navigationError);
        assert.equal(attempted, 1);
        assert.equal(loadProgress().ch2, !rejectSave);
        if (rejectSave) assert.match(overlays.querySelector('.toast')?.textContent ?? '', message);
        else assert.equal(overlays.querySelector('.toast'), null);
      } finally {
        mockLocalStorage.setItem = previousSave;
        router.navigate = previousNavigate;
        closeAllSheets();
      }
    }
  }
}
console.log('issue-9507-learn-load-progress: PASS');
