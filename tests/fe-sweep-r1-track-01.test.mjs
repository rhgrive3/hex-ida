import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { loadPrefs, savePrefs } from '../js/state.js';
import { NavigationHistory } from '../js/navigation.js';

const indexHtml = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const shellCss = fs.readFileSync(new URL('../css/shell.css', import.meta.url), 'utf8');
const mobileCss = fs.readFileSync(new URL('../css/mobile.css', import.meta.url), 'utf8');
const appCss = fs.readFileSync(new URL('../css/app.css', import.meta.url), 'utf8');
const aiPanelCss = fs.readFileSync(new URL('../css/ai/panel.css', import.meta.url), 'utf8');

test('T1-01: .ui-product-chrome:focus-within stays below inspector/backdrop/sheet z-index layers', () => {
  const match = shellCss.match(/\.product-ui-ready\s+\.ui-product-chrome:focus-within\s*\{([^}]*)\}/);
  assert.ok(match, 'css/shell.css must define .product-ui-ready .ui-product-chrome:focus-within');
  assert.ok(!/var\(--ui-z-popover\)/.test(match[1]), 'focus-within must not elevate chrome to --ui-z-popover (80)');
  assert.match(match[1], /z-index:\s*calc\(var\(--ui-z-sticky\)\s*\+\s*10\)/);
});

test('T1-02: index.html apple-touch-icon data URI is valid PNG base64 matching rel=icon', () => {
  const iconMatch = indexHtml.match(/<link rel="icon"[^>]+href="data:image\/png;base64,([^"]+)"/);
  const appleMatch = indexHtml.match(/<link rel="apple-touch-icon"[^>]+href="data:image\/png;base64,([^"]+)"/);
  assert.ok(iconMatch, 'rel=icon PNG data URI must exist');
  assert.ok(appleMatch, 'rel=apple-touch-icon PNG data URI must exist');
  assert.equal(appleMatch[1], iconMatch[1], 'apple-touch-icon base64 must match valid rel=icon base64');
  assert.equal(appleMatch[1].length % 4, 0, 'apple-touch-icon base64 length must be a multiple of 4');
  const buf = Buffer.from(appleMatch[1], 'base64');
  assert.deepEqual(
    buf.subarray(0, 8),
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    'decoded apple-touch-icon must start with PNG magic signature',
  );
});

test('T1-03: tablet AI sheet sits flush at bottom when html.ai-open hides .ui-bottom-nav', () => {
  assert.ok(
    !mobileCss.includes('.ai-panel[data-layout="sheet"] { bottom: calc(58px + var(--ui-safe-bottom)); }'),
    'tablet AI sheet must not float 58px above the bottom edge',
  );
  assert.match(mobileCss, /\.ai-panel\[data-layout="sheet"\]\s*\{\s*bottom:\s*0;\s*\}/);
});

test('T1-04: .selbar uses margin-right on landscape phones instead of no-op bottom/right on position:static', () => {
  assert.ok(
    !mobileCss.includes('.product-ui-ready .ui-code-route .selbar { bottom: calc(58px + var(--ui-safe-bottom)); }'),
    'dead bottom declaration on static .selbar must be removed',
  );
  assert.ok(
    !mobileCss.includes('.product-ui-ready .ui-code-route .selbar { bottom: 0; right: 66px; }'),
    'dead right: 66px declaration on static .selbar must be replaced',
  );
  assert.match(mobileCss, /\.product-ui-ready\s+\.ui-code-route\s+\.selbar\s*\{\s*margin-right:\s*66px;\s*\}/);
});

test('T1-05: .integrity-banner and .status-save-error respect explicit data-theme light/dark overrides', () => {
  assert.match(appCss, /@media \(prefers-color-scheme: dark\)\s*\{\s*:root:not\(\[data-theme="light"\]\)\s+\.integrity-banner\s*\{/);
  assert.match(appCss, /:root\[data-theme="dark"\]\s+\.integrity-banner\s*\{/);
  assert.match(appCss, /@media \(prefers-color-scheme: dark\)\s*\{\s*:root:not\(\[data-theme="light"\]\)\s+\.status-save-error\s*\{/);
  assert.match(appCss, /:root\[data-theme="dark"\]\s+\.status-save-error\s*\{/);
});

test('T1-06: .tag.tag-infer, .conf.lv-high, and .verdict-likely provide dark-mode text color overrides', () => {
  assert.match(appCss, /:root:not\(\[data-theme="light"\]\)\s+\.tag\.tag-infer[\s\S]*?:root:not\(\[data-theme="light"\]\)\s+\.verdict-likely\s+\.role-word\s*\{\s*color:\s*#f5b942;\s*\}/);
  assert.match(appCss, /:root\[data-theme="dark"\]\s+\.tag\.tag-infer[\s\S]*?:root\[data-theme="dark"\]\s+\.verdict-likely\s+\.role-word\s*\{\s*color:\s*#f5b942;\s*\}/);
});

test('T1-07: .ai-panel[hidden] explicitly sets display: none', () => {
  assert.match(aiPanelCss, /\.ai-panel\[hidden\]\s*\{\s*display:\s*none;\s*\}/);
});

test('T1-08: loadPrefs ignores corrupted JSON array values and returns a plain object', () => {
  const prevStorage = globalThis.localStorage;
  const store = new Map([['hexviewer.prefs.v1', '[]']]);
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
  };
  try {
    const prefs = loadPrefs();
    assert.equal(Array.isArray(prefs), false, 'loadPrefs must not return an Array');
    assert.deepEqual(prefs, {});
    prefs.theme = 'dark';
    savePrefs(prefs);
    assert.equal(store.get('hexviewer.prefs.v1'), '{"theme":"dark"}');
  } finally {
    globalThis.localStorage = prevStorage;
  }
});

test('T1-09: NavigationHistory.visit does not overwrite entries when key is undefined or null', () => {
  const nav = new NavigationHistory({ limit: 10 });
  nav.visit({ addr: 0x1000n });
  nav.visit({ addr: 0x2000n });
  assert.equal(nav.entries.length, 2, 'entries without key must not collapse via undefined === undefined');
  assert.equal(nav.snapshot().canBack, true);

  nav.visit({ key: 'k1', addr: 0x3000n });
  nav.visit({ key: 'k1', addr: 0x3000n, label: 'updated' });
  assert.equal(nav.entries.length, 3, 'matching non-null key must still update in-place');
  assert.equal(nav.current().label, 'updated');
});
