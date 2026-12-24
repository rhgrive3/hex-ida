import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { NavigationHistory } from '../js/navigation.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function readText(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

describe('fe-sweep-r2-track-01: Core App Shell, CSS & Navigation regressions', () => {
  it('R2-T1-01: .graph .g-node.caller .g-box has dark-mode overrides for both system and explicit dark themes', () => {
    const appCss = readText('css/app.css');
    assert.match(
      appCss,
      /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root:not\(\[data-theme="light"\]\)\s+\.graph\s+\.g-node\.caller\s+\.g-box\s*\{[^}]*fill:\s*#262f47;\s*stroke:\s*#7583a2/,
    );
    assert.match(
      appCss,
      /:root\[data-theme="dark"\]\s+\.graph\s+\.g-node\.caller\s+\.g-box\s*\{[^}]*fill:\s*#262f47;\s*stroke:\s*#7583a2/,
    );
  });

  it('R2-T1-02: primary accent/danger buttons and toggle checkmarks use var(--ui-surface) instead of hardcoded #fff', () => {
    const componentsCss = readText('css/components.css');
    const panelCss = readText('css/ai/panel.css');

    assert.match(
      componentsCss,
      /\.product-ui-ready\s+\.ui-primary-action\s*\{[^}]*background:\s*var\(--ui-accent\);[^}]*color:\s*var\(--ui-surface\);/,
    );
    assert.match(
      componentsCss,
      /\.product-ui-ready\s+\.ui-choice-row\.toggle\[aria-checked="true"\]\s+\.ui-choice-mark::after\s*\{[^}]*color:\s*var\(--ui-surface\);/,
    );
    assert.match(
      panelCss,
      /\.ai-send\s*\{[^}]*background:\s*var\(--ui-accent\);[^}]*color:\s*var\(--ui-surface\);/,
    );
    assert.match(
      panelCss,
      /\.ai-dialog-confirm\s*\{[^}]*background:\s*var\(--ui-accent\);[^}]*color:\s*var\(--ui-surface\);/,
    );
  });

  it('R2-T1-03: :root[data-theme="dark"] defines --code-str and --code-c-type matching system dark mode', () => {
    const appCss = readText('css/app.css');
    const darkBlockMatch = appCss.match(/:root\[data-theme="dark"\]\s*\{[\s\S]*?\n\}/);
    assert.ok(darkBlockMatch, 'expected :root[data-theme="dark"] block');
    assert.match(darkBlockMatch[0], /--code-str:\s*#ff8170;/);
    assert.match(darkBlockMatch[0], /--code-c-type:\s*#35b7a6;/);
  });

  it('R2-T1-04: .graph .g-arrow.true/false match .g-edge tokens and no unguarded dark media override leaks into light mode', () => {
    const appCss = readText('css/app.css');
    assert.match(appCss, /\.graph\s+\.g-arrow\.true\s*\{\s*fill:\s*var\(--accent\);\s*\}/);
    assert.match(appCss, /\.graph\s+\.g-arrow\.false\s*\{\s*fill:\s*var\(--danger\);\s*\}/);
    assert.equal(
      /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*\.graph\s+\.g-edge\.true/.test(appCss),
      false,
      'must not leave unguarded @media (prefers-color-scheme: dark) .graph override',
    );
  });

  it('R2-T1-05: keyboard-open AI sheet lifts by var(--ui-keyboard-inset) while keeping closed-keyboard bottom: 0', () => {
    const mobileCss = readText('css/mobile.css');
    assert.match(mobileCss, /\.ai-panel\[data-layout="sheet"\]\s*\{\s*bottom:\s*0;\s*\}/);
    assert.match(
      mobileCss,
      /\.product-ui-ready\.ui-keyboard-open\s+\.ai-panel\[data-layout="sheet"\]\s*\{\s*bottom:\s*var\(--ui-keyboard-inset\);\s*\}/,
    );
  });

  it('R2-T1-06: landscape mobile right-dock nav, viewwrap, and selbar account for --ui-safe-right', () => {
    const mobileCss = readText('css/mobile.css');
    assert.match(mobileCss, /width:\s*calc\(66px\s*\+\s*var\(--ui-safe-right\)\);/);
    assert.match(
      mobileCss,
      /\.product-ui-ready\s+\.ui-code-route\s+\.viewwrap\s*\{\s*margin-right:\s*calc\(66px\s*\+\s*var\(--ui-safe-right\)\);\s*\}/,
    );
    assert.match(
      mobileCss,
      /\.product-ui-ready\s+\.ui-code-route\s+\.selbar\s*\{\s*margin-right:\s*calc\(66px\s*\+\s*var\(--ui-safe-right\)\);\s*\}/,
    );
  });

  it('R2-T1-07: NavigationHistory.move rejects NaN, non-integers, and non-numbers without corrupting index', () => {
    const navigated = [];
    const nav = new NavigationHistory({
      limit: 10,
      onNavigate: (entry) => navigated.push(entry),
    });
    nav.visit({ key: 'a', va: 0x1000n });
    nav.visit({ key: 'b', va: 0x2000n });
    assert.equal(nav.index, 1);

    for (const bad of [NaN, 0.5, -0.5, Infinity, -Infinity, '1', null, undefined]) {
      assert.equal(nav.move(bad), false, `move(${String(bad)}) must return false`);
      assert.equal(nav.index, 1, `index must remain 1 after move(${String(bad)})`);
      assert.equal(nav.current()?.key, 'b');
    }
    assert.deepEqual(navigated, []);

    assert.equal(nav.back(), true);
    assert.equal(nav.current()?.key, 'a');
    assert.equal(nav.forward(), true);
    assert.equal(nav.current()?.key, 'b');
  });
});
